import { describe, it, expect } from 'vitest';
import { allocate, relocate, assignmentsHash, checkAllocation, CapacityError, type Candidate, type Centre } from '../../src/domain/allocation.js';
import { demoApplicants, demoCentres } from '../../src/domain/demo.js';

const toCand = (a: ReturnType<typeof demoApplicants>[number]): Candidate => ({ id: a.id, appliedAt: a.appliedAt, prefs: a.districtPrefs, groundFloor: a.groundFloor, scribe: a.scribe });

describe('allocation', () => {
  const apps = demoApplicants(5000, 7).map(toCand);
  const centres = demoCentres(5000, 7);
  const map = new Map(apps.map((c) => [c.id, c]));

  it('seats everyone exactly once, never overfills, meets accessibility', () => {
    const as = allocate(apps, centres);
    expect(checkAllocation(as, centres, map)).toEqual([]);
    expect(as.length).toBe(apps.length);
  });

  it('is deterministic, whatever the input order', () => {
    const a = assignmentsHash(allocate(apps, centres));
    const shuffled = [...apps].reverse();
    const b = assignmentsHash(allocate(shuffled, [...centres].reverse()));
    expect(b).toBe(a);
  });

  it('places accessibility candidates on the ground floor even when they applied last', () => {
    const cs: Centre[] = [{ id: 'C1', district: 'D', seatsPerShift: 4, groundFloorSeats: 1, scribeSlots: 1, active: true }];
    const people: Candidate[] = [
      ...Array.from({ length: 11 }, (_, i) => ({ id: `P${i}`, appliedAt: `2026-01-0${1}T00:00:${String(i).padStart(2, '0')}Z`, prefs: ['D'], groundFloor: false, scribe: false })),
      { id: 'Z-last', appliedAt: '2026-02-01T00:00:00Z', prefs: ['D'], groundFloor: false, scribe: true },
    ];
    const as = allocate(people, cs);
    const z = as.find((a) => a.applicantId === 'Z-last')!;
    expect(z.seatNo).toBe(1);
    expect(checkAllocation(as, cs, new Map(people.map((p) => [p.id, p])))).toEqual([]);
  });

  it('respects preference order, then application time', () => {
    const cs: Centre[] = [
      { id: 'A1', district: 'A', seatsPerShift: 1, groundFloorSeats: 0, scribeSlots: 0, active: true },
      { id: 'B1', district: 'B', seatsPerShift: 10, groundFloorSeats: 0, scribeSlots: 0, active: true },
    ];
    const people: Candidate[] = Array.from({ length: 5 }, (_, i) => ({ id: `P${i}`, appliedAt: `2026-01-01T00:00:0${i}Z`, prefs: ['A', 'B', 'C'], groundFloor: false, scribe: false }));
    const as = allocate(people, cs);
    // District A has 3 seats (1 per shift): the three earliest applicants get them.
    expect(as.filter((a) => a.centreId === 'A1').map((a) => a.applicantId).sort()).toEqual(['P0', 'P1', 'P2']);
  });

  it('fails loudly rather than leaving someone without a seat', () => {
    const cs: Centre[] = [{ id: 'C1', district: 'D', seatsPerShift: 1, groundFloorSeats: 0, scribeSlots: 0, active: true }];
    const people: Candidate[] = Array.from({ length: 4 }, (_, i) => ({ id: `P${i}`, appliedAt: '2026-01-01T00:00:00Z', prefs: ['D'], groundFloor: false, scribe: false }));
    expect(() => allocate(people, cs)).toThrow(CapacityError);
  });

  it('centre cancellation moves only that centre, keeps shifts where possible, and is deterministic', () => {
    const as = allocate(apps, centres);
    const victim = 'C003';
    const moved = relocate(as, centres, victim, map);
    const before = as.filter((a) => a.centreId === victim);
    expect(moved.length).toBe(before.length);
    const after = as.filter((a) => a.centreId !== victim).concat(moved);
    const cancelled = centres.map((c) => (c.id === victim ? { ...c, active: false } : c));
    expect(checkAllocation(after, cancelled, map)).toEqual([]);
    expect(assignmentsHash(relocate(as, centres, victim, map))).toBe(assignmentsHash(moved));
    const sameShift = moved.filter((m) => before.find((b) => b.applicantId === m.applicantId)!.shift === m.shift).length;
    expect(sameShift).toBe(moved.length);
  });

  it('allocates 9 lakh candidates to 450 centres in seconds', () => {
    const big = demoApplicants(900_000, 1).map(toCand);
    const bigCentres = demoCentres(900_000, 1);
    expect(bigCentres.length).toBe(450);
    const t0 = Date.now();
    const as = allocate(big, bigCentres);
    const ms = Date.now() - t0;
    expect(as.length).toBe(900_000);
    expect(checkAllocation(as, bigCentres, new Map(big.map((c) => [c.id, c])))).toEqual([]);
    console.log(`9 lakh allocation: ${ms} ms`);
    expect(ms).toBeLessThan(60_000);
  }, 180_000);
});

describe('demo data', () => {
  it('does not depend on how it is batched', () => {
    const whole = demoApplicants(3000, 42);
    const parts = [...demoApplicants(2000, 42, 1), ...demoApplicants(1000, 42, 2001)];
    expect(parts).toEqual(whole);
  });
});
