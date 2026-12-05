import { describe, it, expect } from 'vitest';
import { encodeSheet, decodeSheet, encodeBatch, decodeBatch, CorruptSheetError } from '../../src/domain/sheetFormat.js';
import { makeEvent, eligibleAsV1, eligibleAsV2, toEligibleV1, toEligibleV2, UnknownVersionError, type ApplicantEligibleV1 } from '../../src/platform/envelope.js';
import { applyStatus, canStartAttempt } from '../../src/domain/payments.js';
import { issueToken, verifyToken, signPayload } from '../../src/platform/auth.js';

describe('sheet images', () => {
  const h = { serial: 'SR-1', applicantId: 'A1', shift: 'S1', centreId: 'C001', bubbles: 'A'.repeat(149) + '-' };
  it('round-trips and detects unreadable marks', () => {
    expect(decodeSheet(encodeSheet(h))).toMatchObject({ ...h, readable: true });
    expect(decodeSheet(encodeSheet({ ...h, bubbles: '?' + h.bubbles.slice(1) })).readable).toBe(false);
  });
  it('detects corruption', () => {
    const b = encodeSheet(h);
    b[50] ^= 1;
    expect(() => decodeSheet(b)).toThrow(CorruptSheetError);
    expect(() => decodeSheet(Buffer.from('nonsense'))).toThrow(CorruptSheetError);
  });
  it('batches round-trip', () => {
    const s = [encodeSheet(h), encodeSheet({ ...h, serial: 'SR-2' })];
    expect(decodeBatch(encodeBatch(s)).map((x) => decodeSheet(x).serial)).toEqual(['SR-1', 'SR-2']);
  });
});

describe('event versioning', () => {
  const v1: ApplicantEligibleV1 = { applicantId: 'A1', name: 'N', dob: '2000-01-01', phone: '+91', districtPrefs: ['X', 'Y', 'Z'], appliedAt: 't', accessibility: { groundFloor: true, scribe: false }, photoKey: null, photoVersion: 1 };
  it('v1 <-> v2 lossless', () => {
    expect(toEligibleV1(toEligibleV2(v1))).toEqual(v1);
  });
  it('consumers read either version', () => {
    expect(eligibleAsV2(makeEvent('applicant.eligible', 1, v1)).preferences[2]).toEqual({ district: 'Z', rank: 3 });
    expect(eligibleAsV1(makeEvent('applicant.eligible', 2, toEligibleV2(v1)))).toEqual(v1);
  });
  it('an unknown future version is a permanent error (DLQ + alert, not a crash loop)', () => {
    expect(() => eligibleAsV2(makeEvent('applicant.eligible', 3, {}))).toThrow(UnknownVersionError);
  });
});

describe('payment state machine', () => {
  it('no new attempt while one is unresolved', () => {
    expect(canStartAttempt([{ orderId: 'a', status: 'pending' }])).toBe(false);
    expect(canStartAttempt([{ orderId: 'a', status: 'failed' }])).toBe(true);
  });
  it('captured is terminal; a duplicate capture is refunded', () => {
    const r = applyStatus({ orderId: 'b', status: 'pending' }, [{ orderId: 'a', status: 'captured', txnId: 't1' }], { status: 'captured', txnId: 't2' });
    expect(r.action).toEqual({ kind: 'refund-duplicate', txnId: 't2' });
    const again = applyStatus(r.next, [], { status: 'failed' });
    expect(again.next.status).toBe('captured');
  });
});

describe('auth', () => {
  it('tokens verify and cannot be forged', () => {
    const t = issueToken('A1', 'candidate');
    expect(verifyToken(t)?.sub).toBe('A1');
    const [body] = t.split('.');
    const forged = Buffer.from(JSON.stringify({ sub: 'A1', role: 'admin', exp: 9e9 })).toString('base64url');
    expect(verifyToken(`${forged}.${t.split('.')[1]}`)).toBeNull();
    expect(body).toBeTruthy();
  });
  it('webhook signatures depend on body and timestamp', () => {
    expect(signPayload('s', '1', '{}')).not.toBe(signPayload('s', '2', '{}'));
  });
});

describe('dates', () => {
  it('DATE columns come back as the same calendar day (no timezone shift)', async () => {
    const pg = (await import('pg')).default;
    await import('../../src/platform/db.js');
    expect(pg.types.getTypeParser(1082)('1998-09-04')).toBe('1998-09-04');
  });
});
