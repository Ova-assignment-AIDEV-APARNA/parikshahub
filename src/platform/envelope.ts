import { randomUUID } from 'node:crypto';
import { currentTraceId, component } from './trace.js';
import { now } from './clock.js';

/**
 * Every message on the broker is an Envelope. The routing key is
 * `<type>.v<version>`, so consumers bind to the versions they understand.
 *
 * Versioning rule (see docs/events.md): a producer that changes a payload
 * shape publishes BOTH the old and new version of each event, with the SAME
 * envelope id, for as long as old consumers exist. A consumer bound to both
 * versions dedupes by id in its inbox, and upcasts older payloads to the
 * newest shape it knows. Old consumers keep receiving the old version.
 */
export interface Envelope<P = any> {
  id: string;
  type: string;
  version: number;
  traceId: string;
  occurredAt: string;
  producer: string;
  key?: string; // ordering / partition key, e.g. applicantId
  payload: P;
}

export function makeEvent<P>(type: string, version: number, payload: P, opts: { id?: string; key?: string } = {}): Envelope<P> {
  return {
    id: opts.id ?? randomUUID(),
    type,
    version,
    traceId: currentTraceId() ?? randomUUID(),
    occurredAt: now().toISOString(),
    producer: component,
    key: opts.key,
    payload,
  };
}

export const routingKey = (e: Pick<Envelope, 'type' | 'version'>) => `${e.type}.v${e.version}`;

// ---------------------------------------------------------------------------
// applicant.eligible: v1 -> v2 (scenario 17)
// ---------------------------------------------------------------------------
export interface ApplicantEligibleV1 {
  applicantId: string;
  name: string;
  dob: string;
  phone: string;
  districtPrefs: string[];
  appliedAt: string;
  accessibility: { groundFloor: boolean; scribe: boolean };
  photoKey: string | null;
  photoVersion: number;
}
export interface ApplicantEligibleV2 {
  applicantId: string;
  person: { fullName: string; dob: string; phone: string };
  preferences: { district: string; rank: number }[];
  appliedAt: string;
  needs: ('GROUND_FLOOR' | 'SCRIBE')[];
  photo: { key: string | null; version: number };
}

export const toEligibleV2 = (v1: ApplicantEligibleV1): ApplicantEligibleV2 => ({
  applicantId: v1.applicantId,
  person: { fullName: v1.name, dob: v1.dob, phone: v1.phone },
  preferences: v1.districtPrefs.map((district, i) => ({ district, rank: i + 1 })),
  appliedAt: v1.appliedAt,
  needs: [
    ...(v1.accessibility.groundFloor || v1.accessibility.scribe ? (['GROUND_FLOOR'] as const) : []),
    ...(v1.accessibility.scribe ? (['SCRIBE'] as const) : []),
  ],
  photo: { key: v1.photoKey, version: v1.photoVersion },
});

export const toEligibleV1 = (v2: ApplicantEligibleV2): ApplicantEligibleV1 => ({
  applicantId: v2.applicantId,
  name: v2.person.fullName,
  dob: v2.person.dob,
  phone: v2.person.phone,
  districtPrefs: [...v2.preferences].sort((a, b) => a.rank - b.rank).map((p) => p.district),
  appliedAt: v2.appliedAt,
  accessibility: { groundFloor: v2.needs.includes('GROUND_FLOOR'), scribe: v2.needs.includes('SCRIBE') },
  photoKey: v2.photo.key,
  photoVersion: v2.photo.version,
});

/** Normalise any known version of applicant.eligible to the v2 shape. */
export function eligibleAsV2(e: Envelope): ApplicantEligibleV2 {
  if (e.version === 2) return e.payload as ApplicantEligibleV2;
  if (e.version === 1) return toEligibleV2(e.payload as ApplicantEligibleV1);
  throw new UnknownVersionError(e);
}
/** Normalise any known version to v1 (used by consumers still written against v1). */
export function eligibleAsV1(e: Envelope): ApplicantEligibleV1 {
  if (e.version === 1) return e.payload as ApplicantEligibleV1;
  if (e.version === 2) return toEligibleV1(e.payload as ApplicantEligibleV2);
  throw new UnknownVersionError(e);
}

/** A version newer than this consumer knows: not retryable, goes to the DLQ with an alert. */
export class UnknownVersionError extends Error {
  readonly permanent = true;
  constructor(e: Envelope) {
    super(`unknown version ${e.type}.v${e.version}`);
  }
}

/** Marker for errors that retrying cannot fix (sent straight to the DLQ). */
export class PermanentError extends Error {
  readonly permanent = true;
}
