import { describe, it, expect } from 'vitest';
import { scoreSheet, normalise, normalisationParams, round2, rankMerit, objectionUpheld, explainKeyChange, stats, type AnswerKey } from '../../src/domain/scoring.js';
import { buildMerit, meritHash } from '../../src/domain/merit.js';

const key = (s: string): AnswerKey => [...s].map((c) => ({ accept: [c as any], dropped: false }));

describe('scoring', () => {
  it('+1 correct, -0.25 wrong, 0 blank', () => {
    const k = key('ABCD');
    expect(scoreSheet('AB--', k)).toMatchObject({ raw: 2, correct: 2, wrong: 0, blank: 2 });
    expect(scoreSheet('BBCA', k)).toMatchObject({ raw: 1.5, correct: 2, wrong: 2 });
  });
  it('a dropped question gives everyone +1, whatever they marked', () => {
    const k = key('ABCD');
    k[3] = { accept: ['D'], dropped: true };
    expect(scoreSheet('ABC-', k).raw).toBe(4);
    expect(scoreSheet('ABCA', k).raw).toBe(4);
  });
  it('a question with two correct answers accepts either', () => {
    const k = key('ABCD');
    k[0] = { accept: ['A', 'B'], dropped: false };
    expect(scoreSheet('BBCD', k).raw).toBe(4);
    expect(scoreSheet('CBCD', k).raw).toBe(2.75);
  });
  it('explains per question why marks changed, and the deltas add up', () => {
    const oldK = key('ABCD');
    const newK = key('ABCA');
    newK[1] = { accept: ['B'], dropped: true };
    const resp = 'AAC-';
    const ex = explainKeyChange(resp, oldK, newK);
    expect(scoreSheet(resp, oldK).raw + ex.reduce((s, e) => s + e.after - e.before, 0)).toBe(scoreSheet(resp, newK).raw);
    expect(ex.map((e) => e.question)).toEqual([2]);
  });
});

describe('normalisation', () => {
  it('applies the published formula and rounds to 2 dp', () => {
    const p = normalisationParams({ S1: [10, 20, 30], S2: [40, 50, 60] });
    const o = stats([10, 20, 30, 40, 50, 60]);
    const expected = round2(((20 - 20) / stats([10, 20, 30]).sd) * o.sd + o.mean);
    expect(normalise(20, 'S1', p)).toBe(expected);
    expect(normalise(50, 'S2', p)).toBe(normalise(20, 'S1', p)); // same z-score, same normalised mark
  });
  it('rounds half away from zero despite binary floats', () => {
    expect(round2(1.005)).toBe(1.01);
    expect(round2(-1.005)).toBe(-1.01);
    expect(round2(2.675)).toBe(2.68);
  });
  it('a shift where everyone scored the same gets the overall mean', () => {
    const p = normalisationParams({ S1: [7, 7, 7], S2: [1, 9] });
    expect(normalise(7, 'S1', p)).toBe(round2(p.overall.mean));
  });
});

describe('merit', () => {
  it('ties: fewer wrong answers, then earlier date of birth, then id', () => {
    const r = rankMerit([
      { applicantId: 'A3', normalised: 50, wrong: 3, dob: '2000-01-01' },
      { applicantId: 'A2', normalised: 50, wrong: 2, dob: '2001-01-01' },
      { applicantId: 'A1', normalised: 50, wrong: 2, dob: '1999-01-01' },
      { applicantId: 'A0', normalised: 51, wrong: 9, dob: '2005-01-01' },
      { applicantId: 'A4', normalised: 50, wrong: 2, dob: '1999-01-01' },
    ]);
    expect(r.map((x) => x.applicantId)).toEqual(['A0', 'A1', 'A4', 'A2', 'A3']);
  });
  it('selection fills vacancies round-robin and is reproducible', () => {
    const rows = Array.from({ length: 10 }, (_, i) => ({ applicantId: `A${i}`, serial: `S${i}`, shift: 'S1', imageKey: 'k', keyVersion: 2, normVersion: 1, raw: i, correct: i, wrong: 0, blank: 0, dropped: 0, normalised: i, provisionalRaw: i, keyChanges: [] }));
    const dob = new Map(rows.map((r) => [r.applicantId, '2000-01-01']));
    const m = buildMerit(rows, dob, [{ id: 'D02', vacancies: 1 }, { id: 'D01', vacancies: 2 }]);
    expect(m.filter((x) => x.deptId).map((x) => `${x.rank}:${x.deptId}`)).toEqual(['1:D01', '2:D02', '3:D01']);
    expect(meritHash(m)).toBe(meritHash(buildMerit([...rows].reverse(), dob, [{ id: 'D01', vacancies: 2 }, { id: 'D02', vacancies: 1 }])));
  });
});

describe('objections', () => {
  it('upheld if the claimed answer is newly accepted, or the question was dropped', () => {
    const a = { accept: ['A' as const], dropped: false };
    expect(objectionUpheld('B', a, { accept: ['B'], dropped: false })).toBe(true);
    expect(objectionUpheld('B', a, { accept: ['A', 'B'], dropped: false })).toBe(true);
    expect(objectionUpheld('C', a, { accept: ['B'], dropped: false })).toBe(false);
    expect(objectionUpheld('C', a, { accept: ['A'], dropped: true })).toBe(true);
    expect(objectionUpheld('A', a, a)).toBe(false);
  });
});
