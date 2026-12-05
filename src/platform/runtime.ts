import express, { type Express, type Request, type Response, type NextFunction } from 'express';
import { Redis } from 'ioredis';
import { createPool, migrateService, resetSchema, type Db } from './db.js';
import { Broker } from './broker.js';
import { startClockSync, setClock, advanceClock, now } from './clock.js';
import { startRelay } from './outbox.js';
import { log, withTrace, currentTraceId, newTraceId } from './trace.js';
import { authenticate, requireRole, serviceToken } from './auth.js';
import { listAlerts } from './alerts.js';
import { config } from './config.js';
import { ensureBucket } from './storage.js';

export interface Ctx {
  service: string;
  schema: string;
  db: Db;
  redis: Redis;
  broker: Broker;
}

/** Connect to everything a component of `service` needs. */
export async function bootstrap(service: string, schema: string, opts: { migrate?: boolean; relay?: boolean } = {}): Promise<Ctx> {
  const redis = new Redis(config.redisUrl, { maxRetriesPerRequest: 2, lazyConnect: false });
  redis.on('error', (e) => log.warn({ err: String(e) }, 'redis error'));
  await startClockSync(redis);
  const db = createPool();
  if (opts.migrate !== false) await migrateService(service, schema);
  await ensureBucket();
  const broker = await Broker.connect(redis);
  if (opts.relay !== false) startRelay(db, broker, schema);
  return { service, schema, db, redis, broker };
}

export function traceMiddleware(req: Request, res: Response, next: NextFunction) {
  const id = req.header('x-trace-id') || newTraceId();
  res.setHeader('x-trace-id', id);
  withTrace(id, () => next());
}

/**
 * Express app with the platform conventions: trace IDs, auth, JSON errors and
 * the admin endpoints every service exposes (health, clock, alerts, queues,
 * invariants, reset).
 */
export function createApp(
  ctx: Ctx,
  hooks: { reset?: () => Promise<void>; invariants?: () => Promise<InvariantResult[]> } = {},
): Express {
  const app = express();
  app.disable('x-powered-by');
  app.use(traceMiddleware);
  // Keep the raw body: webhook signatures are verified over the exact bytes received.
  app.use(express.json({ limit: '20mb', verify: (req: any, _res, buf) => (req.rawBody = buf.toString()) }));
  app.use(authenticate);

  app.get('/health', async (_req, res) => {
    const checks: Record<string, string> = {};
    await ctx.db.query('SELECT 1').then(() => (checks.db = 'ok'), (e) => (checks.db = String(e)));
    await ctx.redis.ping().then(() => (checks.redis = 'ok'), (e) => (checks.redis = String(e)));
    res.status(Object.values(checks).every((v) => v === 'ok') ? 200 : 503).json({ service: ctx.service, now: now(), checks });
  });

  app.post('/admin/clock', requireRole('admin'), async (req, res) => {
    if (req.body.advanceMs) await advanceClock(ctx.redis, Number(req.body.advanceMs));
    else await setClock(ctx.redis, req.body.at ? new Date(req.body.at) : null);
    res.json({ now: now() });
  });
  app.get('/admin/clock', (_req, res) => void res.json({ now: now() }));
  app.get('/admin/alerts', requireRole('admin', 'controller'), async (_req, res) => void res.json(await listAlerts(ctx.redis)));
  app.get('/admin/queues', requireRole('admin', 'controller'), async (_req, res) => void res.json(await ctx.broker.queueDepths()));
  app.get('/admin/outbox', requireRole('admin', 'controller'), async (_req, res) => {
    const { rows: [r] } = await ctx.db.query(`SELECT count(*)::int AS unpublished FROM ${ctx.schema}.outbox WHERE published_at IS NULL`);
    res.json(r);
  });
  // Fault injection (scenario runner): kill a component, or hold it down until released.
  app.post('/admin/chaos', requireRole('admin'), async (req, res) => {
    const { component, action } = req.body as { component: string; action: 'kill' | 'down' | 'up' };
    if (action === 'down') await ctx.redis.set(`chaos:down:${component}`, '1');
    if (action === 'up') await ctx.redis.del(`chaos:down:${component}`);
    if (action === 'kill' || action === 'down') await ctx.redis.publish('chaos', JSON.stringify({ component, action: 'kill' }));
    res.json({ ok: true });
  });
  app.get('/admin/invariants', requireRole('admin'), async (_req, res) => {
    const results = hooks.invariants ? await hooks.invariants() : [];
    res.json({ service: ctx.service, ok: results.every((r) => r.ok), results });
  });
  app.post('/admin/reset', requireRole('admin'), async (_req, res) => {
    if (!config.allowReset) return void res.status(403).json({ error: 'reset disabled' });
    await resetSchema(ctx.db, ctx.schema);
    await hooks.reset?.();
    res.json({ ok: true });
  });
  return app;
}

export function finish(app: Express, port: number, ctx: Ctx) {
  app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
    const status = err.status ?? (err.name === 'ZodError' ? 400 : 500);
    if (status >= 500) log.error({ err: String(err?.stack ?? err) }, 'request failed');
    res.status(status).json({ error: err.expose === false ? 'internal error' : String(err.message ?? err), traceId: currentTraceId() });
  });
  app.listen(port, () => log.info({ port, service: ctx.service }, 'http listening'));
}

export class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

export interface InvariantResult {
  id: string;
  ok: boolean;
  detail?: unknown;
}

/** Call another service's HTTP API, carrying the trace ID. */
export async function callService(url: string, init: { method?: string; body?: unknown; token?: string } = {}) {
  const r = await fetch(url, {
    method: init.method ?? (init.body ? 'POST' : 'GET'),
    headers: {
      'content-type': 'application/json',
      'x-trace-id': currentTraceId() ?? newTraceId(),
      authorization: `Bearer ${init.token ?? serviceToken()}`,
    },
    body: init.body ? JSON.stringify(init.body) : undefined,
    signal: AbortSignal.timeout(10_000),
  });
  const text = await r.text();
  let json: any;
  try {
    json = text ? JSON.parse(text) : undefined;
  } catch {
    json = text;
  }
  return { status: r.status, ok: r.ok, json };
}

/** Run `fn` every `ms` without overlapping runs; errors are logged, not fatal. */
export function every(ms: number, name: string, fn: () => Promise<unknown>) {
  let running = false;
  const t = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      await withTrace(undefined, fn);
    } catch (e: any) {
      log.error({ err: String(e?.stack ?? e), ticker: name }, 'ticker failed');
    } finally {
      running = false;
    }
  }, ms);
  return () => clearInterval(t);
}
