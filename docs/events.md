# Event and queue catalogue

Broker: **RabbitMQ**. Topology is declared in code in one place, `src/platform/topology.ts`, and every process declares it at start-up (idempotent).

## Conventions (all messages)

**Envelope**

```json
{
  "id": "uuid — the logical event id (same across versions of the same event)",
  "type": "applicant.eligible",
  "version": 2,
  "traceId": "uuid — follows the request/job across services and logs",
  "occurredAt": "ISO time from the platform clock",
  "producer": "registration-api",
  "key": "A0000042 — business key (applicant, etc.)",
  "payload": { }
}
```

- **Domain events** go to the topic exchange `events` with routing key `<type>.v<version>`. Consumers bind to the versions they understand.
- **Jobs** (work for workers) go through the default exchange straight to a queue named `jobs.*`, with a priority where the queue supports it.
- **Publishing**: always through the producer's **transactional outbox** (`<schema>.outbox`). The relay publishes with publisher confirms, then marks the row. A crash in between republishes the row, so **every message can arrive more than once**.
- **Consuming**: manual ack, bounded `prefetch` (back-pressure). Every handler is idempotent. Event handlers record `(consumer, event id)` in `<schema>.inbox` in the same transaction as their effects. Job handlers are idempotent through natural keys and state checks.
- **Ordering**: not guaranteed (several relay and consumer replicas). Handlers are written for duplicates, late arrival and reordering (`GREATEST(version)`, `seq` comparisons, "retry until the prerequisite arrives").
- **Retries**: on a handler error the message is re-queued through `<queue>.retry.1000`, `.retry.5000` and `.retry.30000` (TTL queues that dead-letter back), up to the queue's `maxAttempts` (default 6). Then it goes to `<queue>.dlq` and an **alert** is raised (error log plus the `platform:alerts` list, visible at `GET /admin/alerts`). Errors marked permanent (unparseable message, unknown version, unknown card) go to the DLQ straight away.
- **Versioning rule**: a producer changing a payload shape publishes **both** versions with the **same envelope id** for as long as old consumers exist. New consumers bind to both, dedupe by id and upcast. Old consumers keep receiving the old version. A version newer than a consumer knows is a permanent error (DLQ plus alert), never a crash loop. Shown by scenario 17.

## Domain events

| Event | Ver | Producer | Consumers (queue) | Payload | Notes |
|---|---|---|---|---|---|
| `applicant.eligible` | 1 | registration | allocation (`allocation.applicants`), results (`results.applicants`), notification (`notification.recipients`, **v1-only**) | `applicantId, name, dob, phone, districtPrefs[3], appliedAt, accessibility{groundFloor,scribe}, photoKey, photoVersion` | Emitted when the fee is captured or waived. |
| `applicant.eligible` | 2 | registration | allocation, results | `applicantId, person{fullName,dob,phone}, preferences[{district,rank}], appliedAt, needs[GROUND_FLOOR\|SCRIBE], photo{key,version}` | Same envelope id as v1. Which versions are emitted: `PUT /admin/emit-versions`. |
| `applicant.photo_updated` | 1 | registration | allocation | `applicantId, photoKey, photoVersion` | Allocation supersedes the live admit card at **urgent** priority. |
| `fee.paid` | 1 | registration | (audit) | `applicantId, orderId, txnId, amount` | |
| `objection.filed` | 1 | registration | (audit) | `objectionId, applicantId, shift, question, claimed` | |
| `allocation.completed` | 1 | allocation | (audit) | `runId, kind, outputHash, candidates` | |
| `centre.cancelled` | 1 | allocation | (audit) | `centreId, runId, moved` | |
| `seat.reassigned` | 1 | allocation | (audit / future consumers) | `applicantId, centreId, shift, seatNo, runId` | |
| `admitcard.issued` | 1 | allocation | (audit) | `applicantId, cardId, version, centreId, shift` | |
| `admitcard.invalidated` | 1 | allocation | (audit) | `applicantId, cardId, reason, replacedBy` | |
| `sheet.read` | 1 | scanning | scoring (`scoring.sheets`) | `serial, applicantId, shift, centreId, responses(150 chars), imageKey, imageSha, source(omr\|manual)` | Only once attendance says present. |
| `sheet.voided` | 1 | scanning | scoring | `serial, applicantId, shift, reason` | Attendance corrected to absent after release. |
| `scanning.shift_closed` | 1 | scanning | scoring | `shift, sheetCount, serialsHash` | Fixes the sheet set of a shift. Needed before normalisation. |
| `key.published` | 1 | scoring | (audit) | `shift, version, final, entries[150]` | First key of a shift. |
| `key.revised` | 1 | scoring | registration (`registration.key-revisions`) | `shift, version, final, previous[150], entries[150], reason` | Registration decides upheld objections and creates refunds. `entries[i] = {accept: Option[], dropped: bool}`. |
| `results.computed` | 1 | scoring | results (`results.computed`) | `normVersion, keyVersions{shift:v}, params, method, snapshotKey, snapshotSha, candidates, reason, final:true` | Snapshot (JSONL in object storage) is immutable; the sha is verified before use. |
| `result.staged` | 1 | results | (history: used to rebuild the merit list) | `revision, normVersion, snapshotKey, snapshotSha, meritHash, reason` | |
| `result.published` | 1 | results | (history) | `revision, previous, publishAt, meritHash, reason` | |
| `notification.requested` | 1 | allocation, results | notification (`notification.requests`) | `key, applicantId, template, data, channel?` | `key` is the business identity of the message, e.g. `result:r2:A0000042`, `admitcard:A0000042:v2`. |

## Job queues

| Queue | Producer | Worker (component) | Priority | Max attempts | Idempotency |
|---|---|---|---|---|---|
| `jobs.refund` | registration | `registration-worker` | – | 8 | Refund row PK = idempotency key (`OBJ-<objection>` / `DUP-<txn>`); the gateway dedupes on the same key. |
| `jobs.admitcard` | allocation | `admitcard-worker` | **0–10** (bulk 1, urgent reissue 9) | 6 | Card row `pending → generated` transition; deterministic object key. Small prefetch so urgent jobs are picked next. |
| `jobs.ingest` | scanning | `ingest-worker` | – | 6 | Upload `complete → ingested`; images keyed by sha256 (`ON CONFLICT DO NOTHING`). |
| `jobs.omr` | scanning | `omr-worker` | – | 3 | Raw image `pending → decoded/corrupt`; sheet PK = serial. Corrupt images are recorded and alerted, not retried. |
| `jobs.rescore` | scoring | `scoring-worker` | – | 6 | Scores PK `(serial, key_version)`; a redelivered batch inserts nothing new. |
| `jobs.result-fanout` | results | `results-worker` | – | 6 | Pages of 5,000; each page emits `notification.requested` (deduped by key downstream) and the next page job. |
| `jobs.sms` | notification | `sms-worker` | – | 6 | Ledger `(key, channel)` PK + `status='queued'` check; the vendor dedupes `clientMsgId = key:sms`. Global rate limit in Redis. |
| `jobs.whatsapp` | notification | `whatsapp-worker` | – | 6 | Same, `clientMsgId = key:whatsapp`. |

Every queue `Q` also has `Q.retry.1000`, `Q.retry.5000`, `Q.retry.30000` and `Q.dlq`.

## Department notifications (outbound webhooks)

Departments are not on the broker. Each department has an ordered **delivery feed** (`results.dept_deliveries`), sent by `dept-dispatcher`.

- `POST <department endpoint>` with JSON body:
  - first publication: `{ deliveryId, type: "selection.list", revision, departmentId, selected: [{applicantId, rank, selectionId}] }`
  - correction: `{ deliveryId, type: "selection.changed", revision, previousRevision, departmentId, reason, added[], withdrawn[], rankChanged[] }` (sent only to departments whose list changed)
- Headers: `x-ph-timestamp` (unix seconds), `x-ph-delivery` (= `deliveryId`), `x-ph-signature` = hex `HMAC-SHA256(secret, timestamp + "." + rawBody)`.
- **How a department verifies**: recompute the HMAC over the exact raw body with its secret and compare in constant time; reject timestamps older than 5 minutes (replay); store `deliveryId` and ignore repeats (a delivery can arrive twice if a response is lost).
- **Retries**: per department, oldest first (the feed stays in order); back-off 2 s, 4 s, 8 s … capped at 15 minutes, **never given up**. Alerts at 5, 20 and 100 failed attempts. A department down for a day receives everything when it returns (scenario 14).
- **Catch-up / pull**: `GET /api/results/departments/{id}/feed?after=<id>` returns the same deliveries in order. `GET /api/results/departments/{id}/selections` returns the current list.

## Inbound webhooks

| From | Endpoint | Verification |
|---|---|---|
| Payment gateway | `POST /api/registration/payments/callback` | `x-gw-signature = HMAC-SHA256(GATEWAY_CALLBACK_SECRET, ts + "." + rawBody)`. The callback is only a hint: the gateway **status query** decides. |
| SMS / WhatsApp vendors | `POST /api/notification/dlr/{sms\|whatsapp}` | Simulated vendors are unsigned (documented limitation); updates are idempotent. |
