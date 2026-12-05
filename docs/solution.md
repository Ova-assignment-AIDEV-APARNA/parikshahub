# ParikshaHub — solution document

## 1. What I built first, and why

The brief ranks correctness under failure first. So I built the parts that make the ten invariants hold under retries, crashes, duplicates and reordering. Those parts are the same everywhere: a transactional outbox, an inbox for consumers, idempotent workers, a clock the system can be told, and a scenario runner that injects faults and checks the invariants from outside. After that, each service is a fairly thin layer of domain rules on top.

Order of work:

1. Platform library (outbox, inbox, broker with retries and DLQ, envelope and versioning, clock, trace IDs, auth).
2. Pure domain functions (allocation, scoring, normalisation, merit, payments), with unit and property tests.
3. Services in pipeline order: registration → allocation → scanning → scoring → results → notification. Simulators were built alongside.
4. Scenario runner, then each scenario from the brief. Running them found six real bugs (§8).
5. Load test, UI, docs.

**Left out**, deliberately: a real OMR engine (simulated, see §8), real authentication/identity (signed tokens with demo users), multi-region and DR, and a polished UI.

## 2. Requirements I derived

| # | Requirement | From |
|---|---|---|
| R1 | Each applicant pays the exam fee at most once, even if the gateway times out, repeats callbacks, or its callback and status query disagree. The gateway status query is the source of truth. | Finance, INV1, S1 |
| R2 | An upheld objection is refunded exactly once, also across worker crashes. "Upheld" must be defined (see C6). | Finance, INV1, S9 |
| R3 | Allocation is a pure, deterministic function of (eligible candidates, centres). The same data gives byte-identical output, whatever order the input rows come in. | Controller, INV3 |
| R4 | Overfilling must be impossible at the database level, not only in application code. | Controller, INV2 |
| R5 | Accessibility needs are hard constraints: ground floor for any need, plus scribe capacity. | Controller |
| R6 | A centre cancellation moves only that centre's candidates, reissues only their cards, and notifies each exactly once. | Controller, S3 |
| R7 | Admit cards are generated in the background, resumable after crashes, with urgent reissues jumping the bulk queue. Candidates can see where their card is. | S4–S6 |
| R8 | Every distinct sheet image is stored once and every physical sheet is scored once per key version, regardless of re-uploads, broken uploads and re-scans. | Scanning agency, INV4, S7 |
| R9 | Unreadable sheets go to people without stopping the rest. Normalising a shift and publishing must wait for every sheet of that shift. | Scanning agency, S8 |
| R10 | Answer keys and normalisation are versioned data. Every mark records (sheet image, key version, normalisation version). | Experts, INV5 |
| R11 | Results are visible to nobody before the announced minute, and to everybody from it, independently of any background job firing on time. | Chairman, INV6, S12 |
| R12 | A published result never changes in place. A correction is a new numbered revision with a reason and a per-candidate before/after, visible to candidates and to affected departments. | Chairman, INV7, S14 |
| R13 | Lookups (about 20 lakh in the first hour) are served from a read model that survives scoring and the results worker being down, and can be rebuilt from history. | IT cell, S12, S18 |
| R14 | Every candidate is reached on at least one channel; no duplicate on any one channel; the SMS vendor's limit is respected and its silent drops are detected. | IT cell, INV9, S13 |
| R15 | Departments receive signed notifications, in order, and get them even after a day of downtime. They can also pull. | Departments, S14 |
| R16 | Attendance can be late and out of order. A sheet for an absent candidate is flagged, not scored. | S15 |
| R17 | Every request, job and event carries one trace ID. | Architecture |
| R18 | Old and new versions of an event and its consumers run side by side. | S17 |
| R19 | Candidates can only see their own data (INV10). QR checks are public but reveal the minimum. | INV10 |

## 3. Conflicts and open questions — and what I decided

| # | Tension / gap | Decision |
|---|---|---|
| C1 | Chairman: "a published result must never be wrong" vs. scenario 14 (a published result turns out wrong). | Results can't be guaranteed never wrong, but they can be guaranteed never to change *silently*. Publication requires every sheet scored against final keys (INV6). Corrections are append-only revisions with reasons and per-candidate diffs (INV7). |
| C2 | "Live at the exact minute, for everyone at once" vs. 20 lakh lookups. A cron that flips a switch is late or uneven across replicas. | The read model is written to Redis **before** the minute. Every lookup compares `now()` with `publishAt` itself, so visibility doesn't depend on any job running on time. The ticker that marks a revision live only starts notifications. |
| C3 | Allocation "by district preference, then application time" vs. "accessibility needs must be met". Pure time order can give away the last ground-floor seats. | Accessibility candidates are placed first (in application order), then everyone else. A need is a hard constraint; time order is a fairness rule within each group. |
| C4 | "Re-running gives the same result" vs. "a centre cancels". A full re-run after cancellation would move people who don't need to move. | Determinism is defined over the data *including* the cancellation. Full allocation is frozen once admit cards are released (409); after that, only relocation of the cancelled centre's candidates is allowed. Relocation is also deterministic and keeps each candidate's shift when any preferred district has room (all 351 in the test kept it). |
| C5 | Three preferred districts can all be full. | The candidate is placed in the first district (by id) with room and flagged `outsidePreference`. If total suitable capacity is short, the run fails and nothing is written (better than leaving someone without a seat). |
| C6 | "Upheld" is undefined. | Upheld means the claimed answer is accepted by the revised key and wasn't before, or the question was dropped. Every objector to a dropped question is refunded. Objections close once a shift's key is final. |
| C7 | Scanning says "don't wait for unreadable sheets" vs. normalisation needing every raw score of a shift. | Raw scoring never waits. **Closing a shift, and so normalising it and publishing, waits** until the shift has no sheets in review, no pending attendance, no unprocessed uploads and no unresolved corrupt images. |
| C8 | 9 lakh notifications in 30 minutes vs. an SMS vendor limited to 100/s (= 2.5 hours). | SMS alone can't meet the target, and the brief says WhatsApp costs more. I made the primary channel configurable (`PRIMARY_CHANNEL`), defaulting to SMS with WhatsApp fallback (scenario 13). For result day I recommend WhatsApp as primary (or a second SMS account) and have flagged it as a cost decision for the board (operations doc). |
| C9 | The SMS vendor drops 2% *silently*, so "delivered" can't be known directly. | No delivery receipt within `SMS_RECEIPT_TIMEOUT_MS` (production 120 s) means not delivered. The same notification key goes on WhatsApp. A late SMS receipt can mean a candidate gets both, which INV9 allows (different channels). Never twice on one channel. |
| C10 | QR "anyone can check" vs. INV10 privacy. | The QR shows valid/invalid, version, masked name, centre and shift. No photo, no date of birth. The QR carries an HMAC so card ids can't be enumerated. |
| C11 | Selection: the brief gives vacancies per department but no candidate post preferences. | Assumption: the top N (N = total vacancies) are selected and handed to departments round-robin in merit order. This is isolated in `buildMerit()` and is an **open question** for the board. |
| C12 | Merit ties after date of birth. | Final tie-break by applicant id, so the order is total and reproducible. Equal candidates still get distinct ranks. Open question: should they share a rank? |
| C13 | Normalisation details: SD definition, rounding, SD = 0. | Population SD. Round half away from zero to 2 dp, robust to binary floats (`1.005 → 1.01`). A shift with SD 0 gets the overall mean. The method string is stored with every normalisation version. |
| C14 | A sheet for a candidate whose attendance hasn't arrived. | Held as `awaiting_attendance`, never scored. Released when attendance arrives (present), flagged if absent. Absent-after-scored produces `sheet.voided`, so scoring drops it. |
| C15 | Re-scan of the same paper: different image bytes, same serial. | Same serial and same marks = duplicate. Different marks = a `sheet_conflicts` row plus an alert for a person. |
| C16 | The callback and the status query disagree. | The callback is only a trigger for a status query. A pending attempt blocks new attempts until resolved. A reconciler re-queries open attempts. If two attempts somehow both capture, the later one is refunded automatically. |
| C17 | Departments must know "at once" even if they were down. | Push with retries for as long as it takes (back-off capped at 15 min, never given up), plus a pull feed. Each department's feed is delivered in order. |

Open questions I would have emailed the board about: C8 (channel cost), C11 (posts/preferences), C12 (shared ranks), whether candidates allocated outside their preferences may refuse, and how long objection windows stay open.

## 4. Architecture

```mermaid
flowchart LR
  subgraph Edge
    UI[React UI] --> GW[gateway]
  end
  GW --> REG[registration-api]
  GW --> ALLOC[allocation-api]
  GW --> SCAN[scanning-api]
  GW --> SCORE[scoring-api]
  GW --> RES[results-api]
  GW --> NOTIF[notification-api]

  subgraph Broker[RabbitMQ: topic exchange 'events' + job queues]
  end

  REG -- outbox --> Broker
  ALLOC -- outbox --> Broker
  SCAN -- outbox --> Broker
  SCORE -- outbox --> Broker
  RES -- outbox --> Broker
  NOTIF -- outbox --> Broker

  Broker --> RW[registration-worker<br/>refunds, reconciler]
  Broker --> AW[allocation-worker]
  Broker --> ACW[admitcard-worker xN<br/>priority queue]
  Broker --> IW[ingest-worker]
  Broker --> OW[omr-worker xN]
  Broker --> SW[scoring-worker xN<br/>+ finalise process manager]
  Broker --> RSW[results-worker<br/>go-live, fan-out]
  Broker --> NW[notification-worker<br/>fallback sweeper]
  Broker --> SMS[sms-worker xN<br/>global rate limit]
  Broker --> WA[whatsapp-worker]
  DD[dept-dispatcher] --> DEPT[(department endpoints)]

  PG[(PostgreSQL<br/>schema per service)]
  RD[(Redis<br/>read models, clock, rate limit)]
  S3[(MinIO / S3<br/>images, PDFs, snapshots)]

  SIM[simulators: gateway, SMS, WhatsApp, hubs, departments]
  REG <--> SIM
  SMS --> SIM
  WA --> SIM
  SIM -- uploads --> SCAN
```

Data flow for one exam: `applicant.eligible` → allocation and admit cards → hubs upload → `sheet.read` → raw scores per key version → (shifts closed + final keys) → normalisation snapshot → `results.computed` → staged revision → scheduled publication → lookups from Redis, plus `notification.requested` and department deliveries.

### Service boundaries

| Service | Owns (schema) | Why this boundary |
|---|---|---|
| registration | applicants, payment attempts, objections, refunds (`reg`) | All money lives in one place. The two money invariants (fee once, refund once) need row locks across attempts, objections and refunds in a single transaction. |
| allocation | centres, seats, runs, assignments, admit cards (`alloc`) | Seats and cards change together (cancellation = move + reissue atomically). The QR read model is served from here. |
| scanning | uploads, chunks, raw images, sheets, attendance, closures (`scan`) | Ingestion has its own failure modes (broken uploads, duplicates, corrupt images) and its own scale (2 lakh images a night). Attendance lives here because it decides whether a sheet is scorable. |
| scoring | key versions, sheet copies, scores, normalisation versions (`score`) | Versioned marking data. Can be stopped entirely on result day. |
| results | revisions, result rows, candidate changes, department feed (`results`) | The thing that must never change silently, and the hot read path. |
| notification | recipients, delivery ledger (`notif`) | Vendor-facing, rate-limited, its own retry semantics. |

No service reads another's schema. Data crosses boundaries only as events (or immutable snapshots referenced by events). The one place a service calls another synchronously is the simulated vendors.

### Workers

Each kind of worker is a separate process that scales on its own (`docker compose up --scale omr-worker=4`): refunds, applicant projections, admit cards (priority), ingest, OMR, scoring/re-scoring, results fan-out, department dispatch, notification requests, SMS, WhatsApp.

## 5. Decision records

**ADR-01 — RabbitMQ as broker and job queue.** I needed native per-message priority (urgent admit cards), dead-lettering, delayed retry (TTL + DLX), per-consumer prefetch for back-pressure, and topic routing by event version. RabbitMQ has all of these. Kafka would give a replayable log, but I get replay from the outbox tables plus immutable snapshots, and Kafka has no per-message priority and is heavier to run locally. Redis Streams/BullMQ would also work, but I wanted the broker separate from the cache that serves result day.

**ADR-02 — Transactional outbox + inbox everywhere.** State and announcements can't disagree after a crash (architecture requirement). Every service writes events in the same transaction as its state; a relay publishes them (`FOR UPDATE SKIP LOCKED`, so every replica can relay). Consumers record handled event ids in the same transaction as their effects. Published outbox rows are kept as the service's history (used by the merit rebuild).

**ADR-03 — Invariants enforced by the database where possible.** Overfill: seats exist as rows up to capacity, and assignments reference a seat that's UNIQUE. A trigger forbids seats at cancelled centres. One live card per candidate: a partial unique index. One score per (sheet, key version): PK. One refund per obligation: PK = idempotency key. One send per (notification, channel): PK. Application logic can have bugs; these can't be bypassed.

**ADR-04 — Allocation as a pure function, recomputed in memory.** 9 lakh candidates allocate in **1.7 s** in one process (unit test), so recomputing from scratch is cheap. The output hash is stored per run; "verify" recomputes and compares.

**ADR-05 — Payment truth = gateway status query.** Callbacks are signed hints. No second order while one is unresolved, deterministic order ids per attempt, a reconciler for pending attempts, automatic refund of any duplicate capture.

**ADR-06 — Publication gate in the read path.** See C2. The results-api depends only on Redis. Scoring, the results worker and even Postgres can be down at peak.

**ADR-07 — Immutable result snapshots.** Scoring writes each normalisation version as a JSONL snapshot (sha256 in the event). Results stage revisions from snapshots. Rebuilding the merit list re-reads `result.staged` events from the results outbox, re-downloads the snapshots, verifies their hashes, recomputes and compares with the hash in `result.published` (scenario 18).

**ADR-08 — A process manager instead of a choreographed saga for re-scoring.** Revised key → re-score jobs (batches of 1,000 serials) → an idempotent `maybeFinalise()` tick (every 2 s, advisory-locked) that computes normalisation once all prerequisites hold, fingerprinted by its inputs so it never computes twice. If any step fails it retries. Until it succeeds, the previously published revision stays live. A watchdog alerts if re-scoring stalls for 10 minutes.

**ADR-09 — Time is data.** `now()` reads an offset shared through Redis. `POST /admin/clock` moves every process within 200 ms. Publication minutes, payment re-checks, SMS receipt timeouts and department back-off all use it, so the scenarios test "an hour later" and "a day of downtime" in seconds.

**ADR-10 — Event versioning by dual publishing.** See docs/events.md. Scenario 17 runs a v2-aware consumer (allocation) and a v1-only consumer (notification) side by side.

**ADR-11 — One image, many entrypoints.** Every component, the simulators and the test tooling are one Docker image with `main.js <component>`. One build, independent scaling.

**ADR-12 — Signed tokens verified locally.** No auth-service hop on the hot path. Candidates can also look up results with roll number + date of birth, so result day doesn't depend on the login service either.

## 6. Scenarios

All 18 scenarios run end to end through `npm run scenario` against the live system (local process stack, seed 42). Each ends by checking every service's invariants plus the "world" invariants against the simulators (gateway ledger, vendor deliveries, department receipts). Each scenario is also a vitest test (`test/scenarios`).

| # | Scenario | Status | Scale used |
|---|---|---|---|
| 1 | Payment timeout, duplicate and late callbacks | ✅ pass | 1 applicant |
| 2 | Allocation, no overfill, accessibility, identical re-run | ✅ pass | 20,000 live; 9 lakh in unit test (1.7 s) |
| 3 | Centre cancels; only its candidates move; reissue; notify once | ✅ pass | 3,000 (351 moved) |
| 4 | Admit-card worker killed halfway | ✅ pass | 3,000 |
| 5 | Photo update jumps the bulk queue | ✅ pass | 4,000 |
| 6 | Status checks during generation | ✅ pass | 3,000 requests, 50 concurrent |
| 7 | Upload breaks and resumes; same batch twice; re-scan | ✅ pass | 600 sheets |
| 8 | Unreadable sheets to review; scoring doesn't wait unless it must | ✅ pass | 300 of 1,000 |
| 9 | Objections paid (duplicate callbacks), refunded once; refund worker killed | ✅ pass | 600 objections |
| 10 | Revised key (3 changes + 1 drop), re-score, explanations | ✅ pass | 900 |
| 11 | Scoring worker crashes during re-score | ✅ pass | 1,500 sheets |
| 12 | Live at the minute; lookups with scoring stopped | ✅ pass | 900 |
| 13 | SMS 100/s with 2% silent drops → WhatsApp fallback | ✅ pass | 1,500 (34 dropped, 34 fallbacks) |
| 14 | Wrong normalisation corrected; department down for a day | ✅ pass | 900 |
| 15 | Late, out-of-order attendance; absent sheet flagged | ✅ pass | 300 |
| 16 | Corrupt image doesn't block; alert | ✅ pass | 300 |
| 17 | Event v1/v2 side by side | ✅ pass | – |
| 18 | Merit list deleted and rebuilt from history | ✅ pass | 900 |

Property tests: INV1 (2,000 random gateway sequences), INV2 and INV3 (1,000 random sequences of register / add centre / run / cancel, which hit about 890 allocations and 160 relocations), INV4 against the live system (random upload, break, resume, duplicate and re-scan sequences).

Scales are reduced so that the whole suite runs in about 15 minutes on a laptop. Each scenario takes `--scale`.

## 7. Known bugs and limitations

- **OMR is simulated.** A "sheet image" is a binary format carrying the marks plus a checksum (`src/domain/sheetFormat.ts`). Real OMR would replace `decodeSheet()` only.
- **Not tested at full scale end to end.** 9 lakh is tested for allocation only. Throughput numbers are in docs/operations.md and are measured on a 2-vCPU machine running everything.
- **Admit-card PDFs are CPU-bound.** On the test box, adding a second worker didn't raise throughput (about 90 cards/s), because every process shares the same two cores.
- **The read model is not guaranteed to be up to date with Postgres** for admit-card status: a crash between the DB commit and the Redis write leaves the cache stale until the job is redelivered or `/admin/read-model/rebuild` runs. Result lookups don't have this problem (they're written before publication and verified by an invariant).
- **Selection rule is an assumption** (C11).
- **The SMS/WhatsApp receipt webhooks are unsigned** (the simulators don't sign). A real vendor's signature check would go in `POST /dlr/:channel`.
- **Demo auth**: static staff users, HMAC tokens, no revocation.
- **Single Postgres instance** with schema-per-service (one could move each schema to its own database without code changes; there are no cross-schema queries).
- **Not tested against Docker in this environment**: the compose file was validated (`docker compose config`), and the platform, tests and scenarios were run as local processes against Postgres 16, Redis 7, RabbitMQ and an S3-compatible server (moto). `docker compose up` should be run once before submission.
- Timers in docker-compose (SMS receipt timeout 8 s, payment re-check 3 s) are short for demos. Production values are in operations.md.

## 8. Where I used AI, and how I checked it

I used an AI assistant (Claude) heavily, to write most of the code, tests and documents from the design decisions above. I treated its output as untrusted and checked it by:

- **Running everything.** Every scenario runs against the live system with faults injected, and every invariant is checked from inside (per-service SQL checks) and from outside (simulator ledgers).
- **Property tests** that generate sequences nobody hand-picked, with coverage counters so a generator that only produces trivial cases fails the test.
- **Reading failures, not just fixing tests.** Running the scenarios found real defects in the generated code:
  1. Dates of birth shifted by one day (Postgres `date` parsed into a JS Date at IST midnight). This would have broken the merit tie-break. Fixed and regression-tested.
  2. Queued admit cards weren't in the read model, so candidates saw "not released" instead of their queue position (scenario 6).
  3. A delivery receipt could arrive before the worker recorded "sent", so the receipt was lost and a needless WhatsApp went out (scenario 13: 65 fallbacks for 32 drops, now equal).
  4. The SMS limiter shared the vendor's exact limit, so second-boundary drift caused 429s. Now it has 10% headroom.
  5. Re-scans of the same paper were raised as conflicts. Now identical readings count as duplicates. The first version of this fix left those images unaccounted for, and the full scenario run caught it through `INV4.no-image-lost`. They now get an explicit `duplicate` state pointing at the sheet (migration `0001_duplicate_images`).
  6. The scenario runner's "idle" check missed in-flight messages (fixed by also watching the outboxes and requiring consecutive idle readings).
- **Tests that were wrong, not the code**: e.g. scenario 10 expected every candidate to be affected by the dropped question, but candidates who had already answered it correctly aren't affected.
