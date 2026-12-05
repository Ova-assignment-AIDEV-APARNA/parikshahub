import { createHash } from 'node:crypto';
import { rankMerit } from './scoring.js';

// Merit list + selections: a pure function of (snapshot rows, dates of birth,
// department vacancies). Rebuilding from history = running this again.

export interface SnapshotRow {
  applicantId: string;
  serial: string;
  shift: string;
  imageKey: string;
  keyVersion: number;
  normVersion: number;
  raw: number;
  correct: number;
  wrong: number;
  blank: number;
  dropped: number;
  normalised: number;
  provisionalRaw: number | null;
  keyChanges: unknown[];
}
export interface MeritRow extends SnapshotRow {
  rank: number;
  dob: string;
  deptId: string | null;
}

/**
 * Selection rule (assumption, see solution.md): the brief gives no candidate
 * post preferences, so the top N candidates (N = total vacancies) are
 * selected, and handed to departments round-robin in merit order (dept order
 * by id), skipping departments that are full. Deterministic.
 */
export function buildMerit(rows: SnapshotRow[], dob: Map<string, string>, depts: { id: string; vacancies: number }[]): MeritRow[] {
  const ranked = rankMerit(rows.map((r) => ({ ...r, dob: dob.get(r.applicantId) ?? '9999-12-31' })));
  const left = [...depts].sort((a, b) => (a.id < b.id ? -1 : 1)).map((d) => ({ ...d }));
  let i = 0;
  return ranked.map((r) => {
    let deptId: string | null = null;
    for (let tries = 0; tries < left.length; tries++) {
      const d = left[(i + tries) % left.length];
      if (d.vacancies > 0) {
        d.vacancies--;
        deptId = d.id;
        i = (i + tries + 1) % left.length;
        break;
      }
    }
    return { ...r, deptId };
  });
}

export function meritHash(rows: Pick<MeritRow, 'applicantId' | 'rank' | 'normalised' | 'deptId'>[]) {
  const lines = [...rows].sort((a, b) => a.rank - b.rank).map((r) => `${r.rank}|${r.applicantId}|${Number(r.normalised).toFixed(2)}|${r.deptId ?? ''}`);
  return createHash('sha256').update(lines.join('\n')).digest('hex');
}
