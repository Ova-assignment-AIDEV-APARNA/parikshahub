import { describe, it, expect } from 'vitest';
import fc from 'fast-check';
import { allocate, relocate, assignmentsHash, checkAllocation, CapacityError, type Assignment, type Candidate, type Centre } from '../../src/domain/allocation.js';
import { applyStatus, canStartAttempt, type Attempt, type GatewayStatus } from '../../src/domain/payments.js';

// Invariants 1-3 under randomly generated sequences of actions (not hand-picked
// cases). Invariant 4 is tested the same way against the live system in
// test/integration/ingest.property.test.ts.

const DISTRICTS = ['D1', 'D2', 'D3', 'D4'];

const candidateArb = fc.record({
  appliedAt: fc.integer({ min: 0, max: 10_000 }),
  prefs: fc.shuffledSubarray(DISTRICTS, { minLength: 3, maxLength: 3 }),
  groundFloor: fc.boolean({ freq: 8 }) as fc.Arbitrary<boolean>,
  scribe: fc.boolean({ freq: 15 }) as fc.Arbitrary<boolean>,
});
const centreArb = fc.record({
  district: fc.constantFrom(...DISTRICTS),
  seats: fc.integer({ min: 1, max: 12 }),
  ground: fc.integer({ min: 0, max: 12 }),
  scribe: fc.integer({ min: 0, max: 3 }),
});
type Action =
  | { kind: 'register'; c: fc.RecordValue<any> }
  | { kind: 'addCentre'; c: fc.RecordValue<any> }
  | { kind: 'run' }
  | { kind: 'cancel'; pick: number };
const actionArb: fc.Arbitrary<Action> = fc.oneof(
  { weight: 5, arbitrary: candidateArb.map((c) => ({ kind: 'register' as const, c })) },
  { weight: 2, arbitrary: centreArb.map((c) => ({ kind: 'addCentre' as const, c })) },
  { weight: 2, arbitrary: fc.constant({ kind: 'run' as const }) },
  { weight: 1, arbitrary: fc.nat().map((pick) => ({ kind: 'cancel' as const, pick })) },
);

const coverage = { allocations: 0, relocations: 0 };

describe('INV2 + INV3 under random action sequences', () => {
  it('no centre/shift overfilled, one seat each, re-run identical — after any sequence', () => {
    fc.assert(
      fc.property(fc.array(centreArb, { minLength: 3, maxLength: 8 }), fc.array(actionArb, { minLength: 1, maxLength: 80 }), (initialCentres, rest) => {
        const actions: Action[] = [...initialCentres.map((c) => ({ kind: 'addCentre' as const, c })), ...rest];
        const cands: Candidate[] = [];
        const centres: Centre[] = [];
        let current: Assignment[] | null = null;
        for (const a of actions) {
          if (a.kind === 'register') {
            const n = cands.length;
            const groundFloor = a.c.groundFloor || a.c.scribe;
            cands.push({ id: `A${String(n).padStart(4, '0')}`, appliedAt: new Date(a.c.appliedAt * 1000).toISOString(), prefs: a.c.prefs, groundFloor, scribe: a.c.scribe });
          } else if (a.kind === 'addCentre') {
            centres.push({ id: `C${centres.length}`, district: a.c.district, seatsPerShift: a.c.seats, groundFloorSeats: Math.min(a.c.ground, a.c.seats), scribeSlots: a.c.scribe, active: true });
          } else if (a.kind === 'run') {
            try {
              current = allocate(cands, centres);
            } catch (e) {
              if (!(e instanceof CapacityError)) throw e;
              current = null; // refused, nothing written: allowed
              continue;
            }
            const map = new Map(cands.map((c) => [c.id, c]));
            expect(checkAllocation(current, centres, map)).toEqual([]);
            if (current.length) coverage.allocations++;
            // re-run, and re-run on reordered input: identical
            expect(assignmentsHash(allocate([...cands].reverse(), [...centres].reverse()))).toBe(assignmentsHash(current));
          } else if (a.kind === 'cancel' && current) {
            const active = centres.filter((c) => c.active && current!.some((x) => x.centreId === c.id));
            if (!active.length) continue;
            const victim = active[a.pick % active.length];
            const seated = new Map(cands.filter((c) => current!.some((x) => x.applicantId === c.id)).map((c) => [c.id, c]));
            let moved: Assignment[];
            try {
              moved = relocate(current, centres, victim.id, seated);
            } catch (e) {
              if (!(e instanceof CapacityError)) throw e;
              continue; // refused: the centre stays active, nobody moves
            }
            const before = current.filter((x) => x.centreId !== victim.id);
            victim.active = false;
            current = before.concat(moved);
            expect(checkAllocation(current, centres, seated)).toEqual([]);
            // nobody outside the cancelled centre moved
            for (const b of before) expect(current.find((x) => x.applicantId === b.applicantId)).toEqual(b);
            if (moved.length) coverage.relocations++;
          }
        }
      }),
      { numRuns: 1000 },
    );
    // The generator must actually exercise the interesting paths, not just refuse.
    console.log('property coverage', coverage);
    expect(coverage.allocations).toBeGreaterThan(600);
    expect(coverage.relocations).toBeGreaterThan(100);
  });
});

describe('INV1 under random gateway behaviour', () => {
  // A model gateway that captures at most once per order, lies via a lagging
  // status API, delivers callbacks twice/late/never, and a customer who retries.
  it('no applicant is ever charged twice (net of automatic refunds)', () => {
    const step = fc.oneof(
      fc.record({ kind: fc.constant('start' as const) }),
      fc.record({ kind: fc.constant('pay' as const), which: fc.nat() }),
      fc.record({ kind: fc.constant('fail' as const), which: fc.nat() }),
      fc.record({ kind: fc.constant('query' as const), which: fc.nat(), lie: fc.boolean() }),
    );
    fc.assert(
      fc.property(fc.array(step, { maxLength: 40 }), (steps) => {
        const gw = new Map<string, 'created' | 'captured' | 'failed'>();
        let attempts: Attempt[] = [];
        let refunds = 0;
        for (const s of steps) {
          if (s.kind === 'start') {
            if (!canStartAttempt(attempts)) continue;
            const id = `O${attempts.length}`;
            attempts.push({ orderId: id, status: 'pending' });
            gw.set(id, 'created');
          } else if (!attempts.length) continue;
          else {
            const a = attempts[s.which % attempts.length];
            if (s.kind === 'pay' && gw.get(a.orderId) === 'created') gw.set(a.orderId, 'captured');
            if (s.kind === 'fail' && gw.get(a.orderId) === 'created') gw.set(a.orderId, 'failed');
            if (s.kind === 'query') {
              const g = gw.get(a.orderId)!;
              const st: GatewayStatus = s.lie || g === 'created' ? { status: 'pending' } : g === 'captured' ? { status: 'captured', txnId: `T-${a.orderId}` } : { status: 'failed' };
              const { next, action } = applyStatus(a, attempts.filter((x) => x !== a), st);
              attempts = attempts.map((x) => (x === a ? next : x));
              if (action.kind === 'refund-duplicate') refunds++;
            }
          }
        }
        const charged = [...gw.values()].filter((v) => v === 'captured').length - refunds;
        expect(charged).toBeLessThanOrEqual(1);
        expect(attempts.filter((a) => a.status === 'captured').length - refunds).toBeLessThanOrEqual(1);
      }),
      { numRuns: 2000 },
    );
  });
});
