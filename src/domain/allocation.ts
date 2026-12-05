import { createHash } from 'node:crypto';

// Deterministic: same input -> same output. Accessibility candidates first, then
// by application time; preferences in order; most free seats wins within a district.

export const SHIFTS = ['S1', 'S2', 'S3'] as const;
export type ShiftId = (typeof SHIFTS)[number];

export interface Centre {
  id: string;
  district: string;
  seatsPerShift: number;
  groundFloorSeats: number;
  scribeSlots: number; // per shift: candidates with a scribe the centre can host
  active: boolean;
}
export interface Candidate {
  id: string;
  appliedAt: string; // ISO timestamp
  prefs: string[];
  groundFloor: boolean;
  scribe: boolean;
}
export interface Assignment {
  applicantId: string;
  centreId: string;
  shift: ShiftId;
  seatNo: number;
  outsidePreference: boolean;
}

export class CapacityError extends Error {
  constructor(public readonly unplaced: string[]) {
    super(`not enough suitable seats for ${unplaced.length} candidate(s)`);
  }
}

const needsGround = (c: Candidate) => c.groundFloor || c.scribe;

export const candidateOrder = (a: Candidate, b: Candidate) =>
  Number(needsGround(b)) - Number(needsGround(a)) ||
  (a.appliedAt < b.appliedAt ? -1 : a.appliedAt > b.appliedAt ? 1 : 0) ||
  (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

interface Slot {
  centre: Centre;
  shift: ShiftId;
  freeGround: number[]; // ascending seat numbers
  freeUpper: number[];
  scribeLeft: number;
  gi: number; // cursor into freeGround
  ui: number; // cursor into freeUpper
}
const free = (s: Slot) => s.freeGround.length - s.gi + (s.freeUpper.length - s.ui);
const freeGround = (s: Slot) => s.freeGround.length - s.gi;

class SeatMap {
  byDistrict = new Map<string, Slot[]>();
  districts: string[];

  constructor(centres: Centre[], occupied: Iterable<Assignment> = []) {
    const taken = new Set<string>();
    const scribeUsed = new Map<string, number>();
    for (const a of occupied) {
      taken.add(`${a.centreId}|${a.shift}|${a.seatNo}`);
    }
    for (const c of [...centres].sort((a, b) => (a.id < b.id ? -1 : 1))) {
      if (!c.active) continue;
      for (const shift of SHIFTS) {
        const fg: number[] = [];
        const fu: number[] = [];
        for (let n = 1; n <= c.seatsPerShift; n++) {
          if (taken.has(`${c.id}|${shift}|${n}`)) continue;
          (n <= c.groundFloorSeats ? fg : fu).push(n);
        }
        const slot: Slot = { centre: c, shift, freeGround: fg, freeUpper: fu, scribeLeft: c.scribeSlots - (scribeUsed.get(`${c.id}|${shift}`) ?? 0), gi: 0, ui: 0 };
        const list = this.byDistrict.get(c.district) ?? [];
        list.push(slot);
        this.byDistrict.set(c.district, list);
      }
    }
    this.districts = [...this.byDistrict.keys()].sort();
  }

  useScribe(centreId: string, shift: ShiftId) {
    for (const slots of this.byDistrict.values())
      for (const s of slots) if (s.centre.id === centreId && s.shift === shift) s.scribeLeft--;
  }

  pick(district: string, c: Candidate, onlyShift?: ShiftId): Slot | undefined {
    const slots = this.byDistrict.get(district);
    if (!slots) return;
    let best: Slot | undefined;
    let bestFree = 0;
    for (const s of slots) {
      if (onlyShift && s.shift !== onlyShift) continue;
      const f = needsGround(c) ? freeGround(s) : free(s);
      if (f <= 0) continue;
      if (c.scribe && s.scribeLeft <= 0) continue;
      if (f > bestFree) {
        best = s;
        bestFree = f;
      }
    }
    return best;
  }

  take(s: Slot, c: Candidate): number {
    if (c.scribe) s.scribeLeft--;
    if (needsGround(c)) return s.freeGround[s.gi++];
    if (s.ui < s.freeUpper.length) return s.freeUpper[s.ui++];
    return s.freeGround[s.gi++];
  }
}

function place(map: SeatMap, c: Candidate, preferShift?: ShiftId): Assignment | undefined {
  const attempts: [string[], ShiftId | undefined][] = preferShift
    ? [[c.prefs, preferShift], [c.prefs, undefined], [map.districts, preferShift], [map.districts, undefined]]
    : [[c.prefs, undefined], [map.districts, undefined]];
  for (let i = 0; i < attempts.length; i++) {
    const [districts, shift] = attempts[i];
    for (const d of districts) {
      const s = map.pick(d, c, shift);
      if (s) {
        return {
          applicantId: c.id,
          centreId: s.centre.id,
          shift: s.shift,
          seatNo: map.take(s, c),
          outsidePreference: !c.prefs.includes(d),
        };
      }
    }
  }
  return undefined;
}

export function allocate(candidates: Candidate[], centres: Centre[]): Assignment[] {
  const map = new SeatMap(centres);
  const out: Assignment[] = [];
  const unplaced: string[] = [];
  for (const c of [...candidates].sort(candidateOrder)) {
    const a = place(map, c);
    if (a) out.push(a);
    else unplaced.push(c.id);
  }
  if (unplaced.length) throw new CapacityError(unplaced);
  return out;
}

/** Move only the cancelled centre's candidates, keeping their shift where possible. */
export function relocate(current: Assignment[], centres: Centre[], cancelledCentreId: string, candidates: Map<string, Candidate>): Assignment[] {
  const centresAfter = centres.map((c) => (c.id === cancelledCentreId ? { ...c, active: false } : c));
  const staying = current.filter((a) => a.centreId !== cancelledCentreId);
  const moving = current.filter((a) => a.centreId === cancelledCentreId);
  const map = new SeatMap(centresAfter, staying);
  for (const a of staying) if (candidates.get(a.applicantId)?.scribe) map.useScribe(a.centreId, a.shift);
  const order = moving
    .map((a) => ({ a, c: candidates.get(a.applicantId)! }))
    .sort((x, y) => candidateOrder(x.c, y.c));
  const out: Assignment[] = [];
  const unplaced: string[] = [];
  for (const { a, c } of order) {
    const n = place(map, c, a.shift);
    if (n) out.push(n);
    else unplaced.push(c.id);
  }
  if (unplaced.length) throw new CapacityError(unplaced);
  return out;
}

export function assignmentsHash(as: Assignment[]): string {
  const lines = as.map((a) => `${a.applicantId}|${a.centreId}|${a.shift}|${a.seatNo}`).sort();
  return createHash('sha256').update(lines.join('\n')).digest('hex');
}

export function checkAllocation(as: Assignment[], centres: Centre[], candidates: Map<string, Candidate>): string[] {
  const errors: string[] = [];
  const byCentre = new Map(centres.map((c) => [c.id, c]));
  const seats = new Set<string>();
  const people = new Set<string>();
  const counts = new Map<string, number>();
  const scribes = new Map<string, number>();
  for (const a of as) {
    const c = byCentre.get(a.centreId);
    if (!c) errors.push(`${a.applicantId}: unknown centre ${a.centreId}`);
    else {
      if (!c.active) errors.push(`${a.applicantId}: seated at cancelled centre ${c.id}`);
      if (a.seatNo < 1 || a.seatNo > c.seatsPerShift) errors.push(`${a.applicantId}: seat ${a.seatNo} out of range at ${c.id}`);
      const cand = candidates.get(a.applicantId);
      if (cand && needsGround(cand) && a.seatNo > c.groundFloorSeats) errors.push(`${a.applicantId}: needs ground floor, got seat ${a.seatNo}`);
      if (cand?.scribe) scribes.set(`${c.id}|${a.shift}`, (scribes.get(`${c.id}|${a.shift}`) ?? 0) + 1);
    }
    const k = `${a.centreId}|${a.shift}|${a.seatNo}`;
    if (seats.has(k)) errors.push(`seat ${k} double-booked`);
    seats.add(k);
    if (people.has(a.applicantId)) errors.push(`${a.applicantId} holds two seats`);
    people.add(a.applicantId);
    counts.set(`${a.centreId}|${a.shift}`, (counts.get(`${a.centreId}|${a.shift}`) ?? 0) + 1);
  }
  for (const [k, n] of counts) {
    const c = byCentre.get(k.split('|')[0]);
    if (c && n > c.seatsPerShift) errors.push(`${k} overfilled: ${n} > ${c.seatsPerShift}`);
  }
  for (const [k, n] of scribes) {
    const c = byCentre.get(k.split('|')[0]);
    if (c && n > c.scribeSlots) errors.push(`${k} scribe overfilled: ${n} > ${c.scribeSlots}`);
  }
  for (const id of candidates.keys()) if (!people.has(id)) errors.push(`${id} has no seat`);
  return errors;
}
