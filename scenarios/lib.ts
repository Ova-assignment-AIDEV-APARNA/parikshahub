import { issueToken } from '../src/platform/auth.js';
import { config } from '../src/platform/config.js';
import { rng } from '../src/domain/sheetFormat.js';
import { trueKey } from '../src/domain/demo.js';

// Scenario-runner toolkit. Everything goes through the services' documented
// HTTP interfaces (and the simulators' fault switches) — never the databases.

export const ADMIN = issueToken('scenario-runner', 'admin', 6 * 3600);
export const U = {
  reg: config.urls.registration,
  alloc: config.urls.allocation,
  scan: config.urls.scanning,
  score: config.urls.scoring,
  results: config.urls.results,
  notif: config.urls.notification,
  sim: config.urls.simulators,
};
export type Svc = keyof typeof U;

export interface Check {
  name: string;
  ok: boolean;
  detail?: unknown;
}

export class Ctx {
  checks: Check[] = [];
  log: string[] = [];
  rand: () => number;
  constructor(
    public seed: number,
    public scale: number,
    public verbose = false,
  ) {
    this.rand = rng(seed);
  }
  note(msg: string) {
    this.log.push(msg);
    if (this.verbose) console.log(`   · ${msg}`);
  }
  check(name: string, ok: boolean, detail?: unknown) {
    this.checks.push({ name, ok, detail: ok ? undefined : detail });
    if (this.verbose) console.log(`   ${ok ? '✓' : '✗'} ${name}${ok ? '' : ' ' + JSON.stringify(detail)?.slice(0, 300)}`);
  }
  async api(svc: Svc, path: string, opts: { method?: string; body?: unknown; token?: string | null; expect?: number[] } = {}) {
    const headers: Record<string, string> = { 'content-type': 'application/json', 'x-trace-id': `scenario-${this.seed}-${Math.floor(this.rand() * 1e9)}` };
    if (opts.token !== null) headers.authorization = `Bearer ${opts.token ?? ADMIN}`;
    const r = await fetch(`${U[svc]}${path}`, { method: opts.method ?? (opts.body ? 'POST' : 'GET'), headers, body: opts.body ? JSON.stringify(opts.body) : undefined });
    const text = await r.text();
    let json: any;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = text;
    }
    if (opts.expect && !opts.expect.includes(r.status)) throw new Error(`${svc} ${path} -> ${r.status} ${text.slice(0, 300)}`);
    return { status: r.status, json };
  }
  get = (svc: Svc, path: string, token?: string | null) => this.api(svc, path, { token, expect: undefined }).then((r) => r.json);
  post = (svc: Svc, path: string, body: unknown = {}, token?: string) => this.api(svc, path, { body, token, method: 'POST', expect: [200, 201] }).then((r) => r.json);
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function waitFor<T>(what: string, fn: () => Promise<T | false | null | undefined>, timeoutMs = 60_000, everyMs = 300): Promise<T> {
  const t0 = Date.now();
  let last: unknown;
  for (;;) {
    try {
      const v = await fn();
      if (v) return v as T;
      last = v;
    } catch (e) {
      last = e;
    }
    if (Date.now() - t0 > timeoutMs) throw new Error(`timed out waiting for ${what} (last: ${String(last).slice(0, 200)})`);
    await sleep(everyMs);
  }
}

/**
 * Wait until the system is idle: every outbox published and every queue empty,
 * observed several times in a row (a message being handled is not visible in
 * queue depth, so one empty reading is not enough).
 */
export async function quiesce(c: Ctx, timeoutMs = 180_000) {
  let idle = 0;
  await waitFor(
    'system to go idle',
    async () => {
      const q = await c.get('reg', '/admin/queues');
      const busyQueues = Object.values(q as Record<string, { ready: number }>).some((v) => v.ready > 0);
      let unpublished = 0;
      for (const s of ['reg', 'alloc', 'scan', 'score', 'results', 'notif'] as Svc[]) unpublished += (await c.get(s, '/admin/outbox')).unpublished;
      idle = busyQueues || unpublished ? 0 : idle + 1;
      return idle >= 4;
    },
    timeoutMs,
    400,
  );
}

/** Wait until every upload is ingested and every image decoded. */
export async function scanningSettled(c: Ctx) {
  await waitFor('scanning to settle', async () => {
    const s = await c.get('scan', '/stats');
    const open = s.uploads.filter((u: any) => u.status === 'receiving' || u.status === 'complete').reduce((a: number, u: any) => a + u.n, 0);
    const pending = s.images.filter((i: any) => i.status === 'pending').reduce((a: number, i: any) => a + i.n, 0);
    return open === 0 && pending === 0;
  }, 180_000, 500);
  await quiesce(c);
}

export async function resetAll(c: Ctx) {
  for (const s of ['reg', 'alloc', 'scan', 'score', 'results', 'notif'] as Svc[]) await c.post(s, '/admin/reset');
  await c.post('sim', '/reset');
  await c.api('reg', '/admin/clock', { body: { at: null }, method: 'POST' });
  await c.api('reg', '/admin/emit-versions', { method: 'PUT', body: { versions: [1, 2] } });
  await c.api('score', '/admin/normalisation-fault', { method: 'POST', body: {} });
  // Drain anything left in the queues from a previous run.
  await sleep(300);
}

export async function setClock(c: Ctx, at: Date) {
  await c.post('reg', '/admin/clock', { at: at.toISOString() });
  await sleep(500); // every process picks it up within ~200ms
}
export async function advanceClock(c: Ctx, ms: number) {
  await c.post('reg', '/admin/clock', { advanceMs: ms });
  await sleep(500);
}

export async function seedPlatform(c: Ctx, n: number) {
  await c.post('alloc', '/admin/seed-centres', { applicants: n, seed: c.seed });
  await c.post('results', '/admin/seed-departments', { applicants: n });
  await c.post('reg', '/admin/seed', { count: n, seed: c.seed });
  await waitFor('candidates to reach allocation', async () => (await c.get('alloc', '/admin/invariants')).results[0].detail.candidates >= n, 120_000, 500);
}

export async function allocateAndRelease(c: Ctx) {
  const run = await c.post('alloc', '/allocation/runs', { mode: 'commit' });
  await c.post('alloc', '/admit-cards/release');
  return run;
}

export async function waitCardsGenerated(c: Ctx, timeoutMs = 300_000) {
  return waitFor('admit cards generated', async () => {
    const s: { status: string; n: number }[] = await c.get('alloc', '/admit-cards-summary');
    return !s.some((x) => x.status === 'pending') && s.length > 0 && s;
  }, timeoutMs, 1000);
}

export async function assignments(c: Ctx): Promise<{ applicantId: string; centreId: string; shift: string; seatNo: number }[]> {
  return c.get('alloc', '/assignments?limit=50000');
}

/** Mark everyone present except `absent`, in several out-of-order batches per centre/shift. */
export async function sendAttendance(c: Ctx, as: { applicantId: string; centreId: string; shift: string }[], absent = new Set<string>()) {
  const groups = new Map<string, typeof as>();
  for (const a of as) groups.set(`${a.centreId}|${a.shift}`, [...(groups.get(`${a.centreId}|${a.shift}`) ?? []), a]);
  for (const [k, list] of groups) {
    const [centreId, shift] = k.split('|');
    await c.post('scan', '/attendance', { centreId, shift, seq: 1, records: list.map((a) => ({ applicantId: a.applicantId, present: !absent.has(a.applicantId) })) });
  }
}

export async function uploadSheets(c: Ctx, as: { applicantId: string; centreId: string; shift: string }[], opts: { batchSize?: number; unreadable?: number; corrupt?: number; prefix?: string } = {}) {
  const size = opts.batchSize ?? 200;
  const results = [];
  for (let i = 0; i < as.length; i += size) {
    const part = as.slice(i, i + size);
    results.push(
      await c.post('sim', '/hub/send', {
        hubId: `HUB${String((i / size) % 30 + 1).padStart(2, '0')}`,
        batchId: `${opts.prefix ?? 'B'}-${i / size}`,
        seed: c.seed,
        candidates: part,
        unreadable: i === 0 ? opts.unreadable ?? 0 : 0,
        corrupt: i === 0 ? opts.corrupt ?? 0 : 0,
      }),
    );
  }
  await scanningSettled(c);
  return results;
}

export async function resolveReviewQueue(c: Ctx) {
  for (;;) {
    const q = await c.get('scan', '/review-queue?limit=500');
    if (!q.items.length) return;
    for (const it of q.items) await c.post('scan', `/review/${it.serial}`, { responses: it.bubbles.replace(/\?/g, '-') }, REVIEWER);
  }
}
export const REVIEWER = issueToken('reviewer-1', 'reviewer', 6 * 3600);
export const EXPERT = issueToken('expert-1', 'expert', 6 * 3600);
export const CONTROLLER = issueToken('controller-1', 'controller', 6 * 3600);
export const candidateToken = (id: string) => issueToken(id, 'candidate', 3600);

/** Provisional key = true key with 3 deliberate errors (Q5, Q17, Q33), which the revision fixes. */
export function provisionalKey(shift: string, seed: number) {
  const k = [...trueKey(shift, seed)];
  for (const q of [5, 17, 33]) k[q - 1] = 'ABCD'[('ABCD'.indexOf(k[q - 1]) + 1) % 4];
  return k.join('');
}

export async function publishProvisionalKeys(c: Ctx) {
  for (const shift of config.exam.shifts) await c.post('score', `/keys/${shift}`, { answers: provisionalKey(shift, c.seed), reason: 'provisional key' }, EXPERT);
}

/** Revised key: fix 3 answers and drop Q100 (the brief's scenario 10). */
export async function publishFinalKeys(c: Ctx, shifts: readonly string[] = config.exam.shifts) {
  for (const shift of shifts) {
    const t = trueKey(shift, c.seed);
    await c.post('score', `/keys/${shift}`, {
      final: true,
      reason: 'revised after objections: Q5, Q17, Q33 corrected; Q100 dropped',
      changes: [
        { question: 5, accept: [t[4]] },
        { question: 17, accept: [t[16]] },
        { question: 33, accept: [t[32]] },
        { question: 100, dropped: true },
      ],
    }, EXPERT);
  }
}

export async function closeShifts(c: Ctx) {
  for (const shift of config.exam.shifts) await c.post('scan', `/shifts/${shift}/close`, {}, CONTROLLER);
}

/** Collect every service's own invariant checks and record them. */
export async function checkServiceInvariants(c: Ctx) {
  for (const s of ['reg', 'alloc', 'scan', 'score', 'results', 'notif'] as Svc[]) {
    const r = await c.get(s, '/admin/invariants');
    for (const x of r.results) if (!x.id.startsWith('info.')) c.check(`[${s}] ${x.id}`, x.ok, x.detail);
  }
}

/** Invariants checked from outside, against the simulators (the "real world"). */
export async function checkWorldInvariants(c: Ctx) {
  const ledger = await c.get('sim', '/gw/ledger');
  const byRef = new Map<string, number>();
  const dupRefunded = new Set(ledger.refunds.filter((r: any) => r.idempotencyKey.startsWith('DUP-')).map((r: any) => r.txnId));
  for (const cap of ledger.captures) if (cap.orderId.startsWith('FEE-') && !dupRefunded.has(cap.txnId)) byRef.set(cap.ref, (byRef.get(cap.ref) ?? 0) + 1);
  const over = [...byRef].filter(([, n]) => n > 1);
  c.check('INV1 (gateway ledger) no applicant charged the fee twice', over.length === 0, over);
  const refundsPerTxn = new Map<string, number>();
  for (const r of ledger.refunds) refundsPerTxn.set(r.txnId, (refundsPerTxn.get(r.txnId) ?? 0) + 1);
  const multi = [...refundsPerTxn].filter(([, n]) => n > 1);
  c.check('INV1 (gateway ledger) no payment refunded twice', multi.length === 0, multi);

  const deliveries: Record<string, { sms: number; wa: number }> = await c.get('sim', '/vendors/deliveries');
  const dup = Object.entries(deliveries).filter(([, v]) => v.sms > 1 || v.wa > 1);
  c.check('INV9 (vendors) no notification delivered twice on one channel', dup.length === 0, dup.slice(0, 5));

  for (const d of ['D01', 'D02', 'D03']) {
    const rec = await c.get('sim', `/dept/${d}/received`);
    c.check(`dept ${d} received each delivery at most once and all signatures valid`, rec.count === rec.unique && rec.rejected === 0, rec);
  }
}

export async function checkPrivacy(c: Ctx, a: string, b: string) {
  const ta = candidateToken(a);
  const r1 = await c.api('reg', `/applicants/${b}`, { token: ta });
  const r2 = await c.api('alloc', `/admit-cards/${b}`, { token: ta });
  const r3 = await c.api('alloc', `/admit-cards/${b}/pdf`, { token: ta });
  const r4 = await c.api('results', `/results/${b}`, { token: ta });
  const r5 = await c.api('notif', `/notifications/${b}`, { token: ta });
  c.check('INV10 candidate cannot read another candidate (registration, admit card, pdf, result, notifications)', r1.status === 403 && r2.status === 403 && r3.status === 403 && [404, 200].includes(r4.status) && r4.json?.normalised === undefined && r5.status === 403, [r1.status, r2.status, r3.status, r4.status, r5.status]);
}
