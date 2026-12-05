import { describe, it, expect, beforeAll } from 'vitest';
import fc from 'fast-check';
import { Ctx, resetAll, seedPlatform, assignments, sendAttendance, publishProvisionalKeys, scanningSettled, CONTROLLER } from '../../scenarios/lib.js';
import { config } from '../../src/platform/config.js';

// INVARIANT 4 against the LIVE system, under randomly generated sequences of
// hub behaviour: partial uploads, resumes, duplicate batches, re-scans of the
// same sheets under new batch ids, in any order. Afterwards every sheet that
// was ever sent exists exactly once and was scored exactly once.

const live = await fetch(`${config.urls.scanning}/health`).then((r) => r.ok, () => false);

type Op =
  | { kind: 'send'; batch: number; from: number; len: number; breakAfter: number | null; chunk: number }
  | { kind: 'resume'; batch: number }
  | { kind: 'resend'; batch: number }
  | { kind: 'rescan'; batch: number; from: number; len: number };

const opArb: fc.Arbitrary<Op> = fc.oneof(
  fc.record({ kind: fc.constant('send' as const), batch: fc.integer({ min: 0, max: 4 }), from: fc.integer({ min: 0, max: 50 }), len: fc.integer({ min: 1, max: 30 }), breakAfter: fc.option(fc.integer({ min: 0, max: 2 })), chunk: fc.constantFrom(4096, 8192, 65536) }),
  fc.record({ kind: fc.constant('resume' as const), batch: fc.integer({ min: 0, max: 4 }) }),
  fc.record({ kind: fc.constant('resend' as const), batch: fc.integer({ min: 0, max: 4 }) }),
  fc.record({ kind: fc.constant('rescan' as const), batch: fc.integer({ min: 0, max: 4 }), from: fc.integer({ min: 0, max: 50 }), len: fc.integer({ min: 1, max: 20 }) }),
);

describe.skipIf(!live)('INV4 (live): no sheet lost or scored twice under random upload sequences', () => {
  beforeAll(() => {}, 1000);
  it('holds for random sequences', async () => {
    let run = 0;
    await fc.assert(
      fc.asyncProperty(fc.array(opArb, { minLength: 3, maxLength: 12 }), async (ops) => {
        run++;
        const c = new Ctx(1000 + run, 80, false);
        await resetAll(c);
        await seedPlatform(c, 80);
        await c.post('alloc', '/allocation/runs', { mode: 'commit' }, CONTROLLER);
        const as = await assignments(c);
        await publishProvisionalKeys(c);
        await sendAttendance(c, as);
        const sent = new Set<string>();
        const batches = new Map<number, { hubId: string; batchId: string }>();
        for (const op of ops) {
          if (op.kind === 'send' && !batches.has(op.batch)) {
            const cands = as.slice(op.from, op.from + op.len);
            if (!cands.length) continue;
            const b = { hubId: `HUB0${op.batch % 3}`, batchId: `p-${op.batch}` };
            batches.set(op.batch, b);
            await c.post('sim', '/hub/send', { ...b, seed: c.seed, candidates: cands, chunkSize: op.chunk, breakAfterChunks: op.breakAfter ?? undefined });
            cands.forEach((x) => sent.add(x.applicantId));
          } else if ((op.kind === 'resume' || op.kind === 'resend') && batches.has(op.batch)) {
            await c.post('sim', '/hub/resume', batches.get(op.batch));
          } else if (op.kind === 'rescan') {
            const cands = as.slice(op.from, op.from + op.len);
            if (!cands.length) continue;
            await c.post('sim', '/hub/send', { hubId: 'HUB09', batchId: `rescan-${run}-${op.batch}-${op.from}`, seed: c.seed, candidates: cands });
            cands.forEach((x) => sent.add(x.applicantId));
          }
        }
        // Hubs eventually finish every upload they started.
        for (const b of batches.values()) await c.post('sim', '/hub/resume', b);
        await scanningSettled(c);
        const stats = await c.get('scan', '/stats');
        const sheets = stats.sheets.reduce((s: number, x: any) => s + x.n, 0);
        expect(sheets).toBe(sent.size);
        const st = await c.get('score', '/status');
        const scoredSheets = Object.values(st.shifts as Record<string, any>).reduce((s: number, x: any) => s + x.sheets, 0);
        const scored = Object.values(st.shifts as Record<string, any>).reduce((s: number, x: any) => s + x.scored_latest, 0);
        expect(scoredSheets).toBe(sent.size);
        expect(scored).toBe(sent.size);
        for (const svc of ['scan', 'score'] as const) {
          const inv = await c.get(svc, '/admin/invariants');
          expect(inv.ok, JSON.stringify(inv)).toBe(true);
        }
      }),
      { numRuns: Number(process.env.PROPERTY_RUNS ?? 8), seed: Number(process.env.SEED ?? 42) },
    );
  }, 900_000);
});
