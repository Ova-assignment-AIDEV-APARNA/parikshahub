// The single source of truth for exchanges, queues and bindings. Every process
// declares the whole topology at start-up (declarations are idempotent), so a
// message is never published to a queue that does not exist yet.
// docs/events.md is the human-readable version of this file.

export const EVENTS_EXCHANGE = 'events';

export interface QueueDef {
  name: string;
  bindings?: string[]; // routing keys on the `events` topic exchange
  maxPriority?: number; // enables priority queue (urgent jobs jump bulk)
  maxAttempts?: number; // then -> <name>.dlq + alert
}

export const RETRY_TIERS_MS = [1_000, 5_000, 30_000];

export const QUEUES: Record<string, QueueDef> = {
  // registration
  regKeyRevisions: { name: 'registration.key-revisions', bindings: ['key.revised.v1'] },
  refundJobs: { name: 'jobs.refund', maxAttempts: 8 },
  // allocation
  allocApplicants: {
    name: 'allocation.applicants',
    bindings: ['applicant.eligible.v1', 'applicant.eligible.v2', 'applicant.photo_updated.v1'],
  },
  admitCardJobs: { name: 'jobs.admitcard', maxPriority: 10 },
  // scanning
  ingestJobs: { name: 'jobs.ingest' },
  omrJobs: { name: 'jobs.omr', maxAttempts: 3 },
  // scoring
  scoringSheets: {
    name: 'scoring.sheets',
    bindings: ['sheet.read.v1', 'sheet.voided.v1', 'scanning.shift_closed.v1'],
  },
  rescoreJobs: { name: 'jobs.rescore' },
  // results
  resultsApplicants: { name: 'results.applicants', bindings: ['applicant.eligible.v1', 'applicant.eligible.v2'] },
  resultsComputed: { name: 'results.computed', bindings: ['results.computed.v1'] },
  resultFanoutJobs: { name: 'jobs.result-fanout' },
  // notification — deliberately a v1-only consumer (scenario 17: old version still running)
  notifRecipients: { name: 'notification.recipients', bindings: ['applicant.eligible.v1'] },
  notifRequests: { name: 'notification.requests', bindings: ['notification.requested.v1'] },
  smsJobs: { name: 'jobs.sms' },
  waJobs: { name: 'jobs.whatsapp' },
};
