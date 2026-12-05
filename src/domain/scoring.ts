
export type Option = 'A' | 'B' | 'C' | 'D';
export interface KeyEntry {
  accept: Option[]; // more than one = any of them is correct
  dropped: boolean; // dropped: everyone gets +1, whatever they marked
}
export type AnswerKey = KeyEntry[];

export interface RawScore {
  raw: number;
  correct: number;
  wrong: number;
  blank: number;
  dropped: number;
}

// Work in quarter marks to avoid float drift.
export function scoreSheet(responses: string, key: AnswerKey): RawScore {
  if (responses.length !== key.length) throw new Error(`responses length ${responses.length} != key length ${key.length}`);
  let q = 0;
  let correct = 0,
    wrong = 0,
    blank = 0,
    dropped = 0;
  for (let i = 0; i < key.length; i++) {
    const k = key[i];
    const r = responses[i];
    if (k.dropped) {
      dropped++;
      q += 4;
      continue;
    }
    if (r === '-' || r === ' ') {
      blank++;
      continue;
    }
    if (k.accept.includes(r as Option)) {
      correct++;
      q += 4;
    } else {
      wrong++;
      q -= 1;
    }
  }
  return { raw: q / 4, correct, wrong, blank, dropped };
}

/** Questions whose marks changed between two key versions. */
export function explainKeyChange(responses: string, oldKey: AnswerKey, newKey: AnswerKey) {
  const changes: { question: number; marked: string; before: number; after: number; why: string }[] = [];
  const mark = (r: string, k: KeyEntry) => (k.dropped ? 1 : r === '-' ? 0 : k.accept.includes(r as Option) ? 1 : -0.25);
  for (let i = 0; i < newKey.length; i++) {
    const before = mark(responses[i], oldKey[i]);
    const after = mark(responses[i], newKey[i]);
    if (before !== after) {
      const why = newKey[i].dropped
        ? 'question dropped: everyone gets +1'
        : newKey[i].accept.length > 1
          ? `answer key now accepts ${newKey[i].accept.join(' or ')}`
          : `answer changed from ${oldKey[i].accept.join('/')} to ${newKey[i].accept.join('/')}`;
      changes.push({ question: i + 1, marked: responses[i], before, after, why });
    }
  }
  return changes;
}

export const round2 = (x: number) => {
  // Half away from zero; epsilon handles cases like 1.005.
  const s = Math.sign(x) || 1;
  return (s * Math.round(Math.abs(x) * 100 + 1e-9)) / 100;
};

export interface Stats {
  n: number;
  mean: number;
  sd: number; // population standard deviation
}
export function stats(xs: number[]): Stats {
  const n = xs.length;
  if (!n) return { n: 0, mean: 0, sd: 0 };
  let sum = 0;
  for (const x of xs) sum += x;
  const mean = sum / n;
  let ss = 0;
  for (const x of xs) ss += (x - mean) ** 2;
  return { n, mean, sd: Math.sqrt(ss / n) };
}

export interface NormalisationParams {
  perShift: Record<string, Stats>;
  overall: Stats;
}

export function normalisationParams(rawByShift: Record<string, number[]>): NormalisationParams {
  const perShift: Record<string, Stats> = {};
  const all: number[] = [];
  for (const shift of Object.keys(rawByShift).sort()) {
    perShift[shift] = stats(rawByShift[shift]);
    all.push(...rawByShift[shift]);
  }
  return { perShift, overall: stats(all) };
}

// (raw - shift mean) / shift SD * overall SD + overall mean. SD 0 -> overall mean.
export function normalise(raw: number, shift: string, p: NormalisationParams): number {
  const s = p.perShift[shift];
  if (!s) throw new Error(`no normalisation stats for shift ${shift}`);
  const z = s.sd === 0 ? 0 : (raw - s.mean) / s.sd;
  return round2(z * p.overall.sd + p.overall.mean);
}

export interface MeritInput {
  applicantId: string;
  normalised: number;
  wrong: number;
  dob: string; // YYYY-MM-DD
}

// Normalised desc, fewer wrong, earlier DOB, then applicant id.
export function meritCompare(a: MeritInput, b: MeritInput) {
  return b.normalised - a.normalised || a.wrong - b.wrong || (a.dob < b.dob ? -1 : a.dob > b.dob ? 1 : 0) || (a.applicantId < b.applicantId ? -1 : a.applicantId > b.applicantId ? 1 : 0);
}

export function rankMerit<T extends MeritInput>(rows: T[]): (T & { rank: number })[] {
  return [...rows].sort(meritCompare).map((r, i) => ({ ...r, rank: i + 1 }));
}

export function objectionUpheld(claimed: string, oldEntry: KeyEntry, newEntry: KeyEntry) {
  if (newEntry.dropped) return true;
  return newEntry.accept.includes(claimed as Option) && !oldEntry.accept.includes(claimed as Option);
}
