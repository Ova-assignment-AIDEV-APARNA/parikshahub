import { rng } from './sheetFormat.js';
import type { Centre } from './allocation.js';

// Deterministic demo data. Same (count, seed) -> same applicants and centres.

export const DISTRICTS = Array.from({ length: 30 }, (_, i) => `DIST${String(i + 1).padStart(2, '0')}`);

export interface DemoApplicant {
  id: string;
  name: string;
  dob: string;
  phone: string;
  districtPrefs: string[];
  groundFloor: boolean;
  scribe: boolean;
  appliedAt: string;
  feeWaiver: boolean;
}

export const applicantId = (n: number) => `A${String(n).padStart(7, '0')}`;

export function demoApplicants(count: number, seed: number, start = 1): DemoApplicant[] {
  const base = Date.parse('2026-08-01T04:30:00Z');
  const out: DemoApplicant[] = [];
  for (let i = 0; i < count; i++) {
    const n = start + i;
    // Each applicant depends only on (seed, n), so batching never changes the data.
    const r = rng(seed * 7919 + n * 104_729);
    r();
    // Skewed first preference: a few "popular" districts fill up, exercising fallback rules.
    const first = DISTRICTS[Math.floor(r() ** 1.6 * DISTRICTS.length)];
    const prefs = [first];
    while (prefs.length < 3) {
      const d = DISTRICTS[Math.floor(r() * DISTRICTS.length)];
      if (!prefs.includes(d)) prefs.push(d);
    }
    const y = 1990 + Math.floor(r() * 14);
    const m = 1 + Math.floor(r() * 12);
    const d = 1 + Math.floor(r() * 28);
    const scribe = r() < 0.005;
    out.push({
      id: applicantId(n),
      name: `Candidate ${n}`,
      dob: `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`,
      phone: `+9190${String(10_000_000 + n).slice(-8)}`,
      districtPrefs: prefs,
      groundFloor: scribe || r() < 0.015,
      scribe,
      appliedAt: new Date(base + n * 2_000 + Math.floor(r() * 1000)).toISOString(),
      feeWaiver: r() < 0.1,
    });
  }
  return out;
}

/** Centres sized so total seats are ~20% above the number of applicants. */
export function demoCentres(applicants: number, seed: number, count?: number): Centre[] {
  const r = rng(seed * 104729 + 17);
  const n = count ?? Math.min(450, Math.max(DISTRICTS.length, Math.round(applicants / 2000)));
  const perShift = Math.min(1200, Math.max(200, Math.ceil((applicants * 1.2) / (n * 3))));
  const out: Centre[] = [];
  for (let i = 0; i < n; i++) {
    const seats = Math.min(1200, Math.max(200, Math.round(perShift * (0.8 + r() * 0.4))));
    out.push({
      id: `C${String(i + 1).padStart(3, '0')}`,
      district: DISTRICTS[i % DISTRICTS.length],
      seatsPerShift: seats,
      groundFloorSeats: Math.round(seats * 0.25),
      scribeSlots: Math.max(2, Math.round(seats * 0.02)),
      active: true,
    });
  }
  return out;
}

/** The "true" answers of a shift's paper (what the experts eventually agree on). */
export function trueKey(shift: string, seed = 1): string {
  const r = rng(seed * 31 + shift.charCodeAt(1) * 1009);
  return Array.from({ length: 150 }, () => 'ABCD'[Math.floor(r() * 4)]).join('');
}

/** Simulated candidate responses: ability in [0,1] drives the share of correct answers. */
export function simulatedResponses(applicantId: string, shift: string, seed = 1): string {
  const key = trueKey(shift, seed);
  const n = Number(applicantId.replace(/\D/g, '')) || 1;
  const r = rng(seed * 65537 + n);
  // Shifts differ in difficulty, which is why normalisation exists.
  const difficulty = { S1: 0.0, S2: -0.08, S3: 0.06 }[shift] ?? 0;
  const ability = Math.min(0.95, Math.max(0.1, 0.35 + r() * 0.5 + difficulty));
  let out = '';
  for (let i = 0; i < 150; i++) {
    const x = r();
    if (x < ability) out += key[i];
    else if (x < ability + (1 - ability) * 0.4) out += '-';
    else out += 'ABCD'.replace(key[i], '')[Math.floor(r() * 3)];
  }
  return out;
}

/** Recruiting departments and their vacancies, scaled to the applicant count. */
export function demoDepartments(applicants: number) {
  const totalPosts = Math.max(40, Math.round((applicants / 900_000) * 3200));
  return Array.from({ length: 40 }, (_, i) => ({
    id: `D${String(i + 1).padStart(2, '0')}`,
    name: `Department ${i + 1}`,
    vacancies: Math.floor(totalPosts / 40) + (i < totalPosts % 40 ? 1 : 0),
  }));
}
