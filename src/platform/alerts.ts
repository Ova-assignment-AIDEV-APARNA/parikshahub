import type { Redis } from 'ioredis';
import { log, currentTraceId, component } from './trace.js';
import { nowMs } from './clock.js';

// "Someone is told": alerts go to the log at error level (where a log-based
// alert rule pages on-call, see docs/operations.md) and to a capped Redis
// list that the ops UI and GET /admin/alerts on every service show.
export const ALERTS_KEY = 'platform:alerts';

export async function raiseAlert(redis: Redis | undefined, a: Record<string, unknown> & { kind: string }) {
  const rec = { ...a, component, traceId: currentTraceId(), at: new Date(nowMs()).toISOString() };
  log.error({ alert: rec }, `ALERT ${a.kind}`);
  if (!redis) return;
  try {
    await redis.lpush(ALERTS_KEY, JSON.stringify(rec));
    await redis.ltrim(ALERTS_KEY, 0, 999);
  } catch (e) {
    log.error({ err: String(e) }, 'could not record alert in redis');
  }
}

export async function listAlerts(redis: Redis, limit = 100) {
  return (await redis.lrange(ALERTS_KEY, 0, limit - 1)).map((s) => JSON.parse(s));
}
