# Operations

## 1. Deployed setup

**Status: deployment is a TODO for the submitter.** No public URL was set up while building. The intended setup is below, with the exact commands.

Demo deployment (one VM, the same compose file the reviewer runs):

- 1 × 4 vCPU / 8 GB VM (e.g. AWS `c6i.xlarge` or a Hetzner CPX31), Ubuntu, Docker.
- `git clone … && cd parikshahub && cp .env.example .env` (set `AUTH_SECRET`, `GATEWAY_CALLBACK_SECRET`, `PUBLIC_BASE_URL=https://<domain>`).
- `docker compose up -d --build` (starts everything and seeds demo data: `SEED_APPLICANTS=5000`, published result).
- TLS: Caddy in front of the gateway: `caddy reverse-proxy --from <domain> --to localhost:8080`.
- Only port 443 (gateway) is public. RabbitMQ (15672) and MinIO (9001) consoles are bound to localhost / SSH tunnel.
- `ALLOW_RESET=true` is kept on the demo so reviewers can run the scenario runner against it. In production it must be `false`.

Production shape (what I would run for the board):

| Component | Production | Replicas on result day |
|---|---|---|
| gateway + results-api | stateless containers behind a load balancer (ECS/Kubernetes) | 4 × 2 vCPU (see §3) |
| other APIs | stateless containers | 2 each |
| workers | containers, autoscaled on queue depth | admit-card 8, omr 4, scoring 4, sms 2, whatsapp 2 |
| PostgreSQL | managed (RDS/Cloud SQL), Multi-AZ, PITR | 1 primary + 1 standby |
| Redis | managed (ElastiCache), primary + replica, AOF | 1+1 |
| RabbitMQ | managed (Amazon MQ) or a 3-node quorum-queue cluster | 3 |
| Object storage | S3 with versioning; CDN for admit-card downloads | – |

## 2. Admit-card release

**Measured** (local, 2 vCPU running Postgres, Redis, RabbitMQ, S3 emulator and all 19 components together):

| Measure | Value |
|---|---|
| Release (create 6,000 card rows + jobs) | 0.7 s → ~120 s for 9 lakh (batches of 5,000) |
| Generation, 1 worker | 89 cards/s |
| Generation, 2 workers | 92 cards/s: **no gain, the box was CPU-bound** (PDF rendering competes with everything else) |
| PDF size | ~4.3 KB (no real photo; ~40 KB with a photo) |
| 3,000 status checks while generating, 50 concurrent | 2.7–3.4 s total, 0 errors |
| Urgent reissue while 4,000-card bulk run in progress | done before the bulk run finished (scenario 5) |

**Estimate for 9 lakh** (not measured at that scale): about 45 cards/s per vCPU. With 8 admit-card workers on dedicated vCPUs that's ≈ 360/s, so **≈ 42 minutes** for 9 lakh. Even one worker finishes in under 3 hours, well inside "release, then 48 hours of downloads".

**Downloads**: 9 lakh in 48 h ≈ 5/s on average. Assume a 20× peak ≈ 100/s, at about 40 KB each ≈ 4 MB/s. In production, PDFs are served from S3 through a CDN with short-lived signed URLs; the API only checks status (Redis).

**What breaks first**: CPU on the admit-card workers (the queue just gets longer and drains; candidates see their position). Then S3 PUT rate (not close at 360/s).
**How the queue drains**: priority queue. Bulk jobs at priority 1, reissues at 9, prefetch 4, so a reissue waits at most ~4 jobs per worker.

## 3. Result day

**Measured lookup load test** (`npm run load`, 3,000 distinct candidates, 8 s per step, everything on the same 2-vCPU box, one results-api process):

| scenario | connections | req/s | p50 ms | p99 ms | max ms | errors |
|---|---:|---:|---:|---:|---:|---:|
| normal | 10 | 352 | 20 | 132 | 271 | 0 |
| normal | 50 | 2,758 | 12 | 75 | 454 | 0 |
| normal | 100 | 3,496 | 23 | 99 | 134 | 0 |
| normal | 200 | 3,430 | 47 | 180 | 1,249 | 0 |
| normal | 400 | 4,200 | 77 | 192 | 5,419 | 0 |
| scoring + results-worker **stopped** | 100 | 4,732 | 18 | 52 | 88 | 0 |

(The 10-connection row includes warm-up.) **Where it starts to struggle**: throughput plateaus at ~3,500–4,500 req/s per process. Above ~200 concurrent connections, latency rises sharply (max over 1 s). One Node process is the limit, not Redis.

**Sizing**: 20 lakh lookups in the first hour = 556/s on average. Assume the first 5 minutes run at 10× ≈ 5,500/s. **4 results-api replicas (2 vCPU each) give ≈ 14,000/s**, about 2.5× headroom. Redis does one `HGET` per lookup (~1 KB values) and handles this easily on one node. Lookups never touch Postgres, scoring or the results worker.

**Notifications**: 9 lakh in 30 minutes needs 500/s.
- SMS at our 90/s ceiling (vendor 100/s) = **2.8 hours**: SMS alone cannot meet the target (solution doc C8).
- Plan: `PRIMARY_CHANNEL=whatsapp` for the result blast (assuming the WhatsApp provider tier allows ≥ 500/s; to confirm with the vendor), with SMS used for admit-card reissues and as a second channel. Or contract a second SMS sender ID/account. **This is a cost decision for the board.**
- Fallback for silent SMS drops: no receipt in 120 s → WhatsApp (scenario 13: 34 drops, 34 fallbacks, 0 duplicates per channel).

**What breaks first on result day**: (1) the notification channel (vendor rate), which queues safely and drains at the rate limit; (2) results-api CPU, which scales horizontally; (3) Redis network if values grow. Nothing on the lookup path depends on Postgres.

**Re-scoring and republishing** (revised key / correction): re-score jobs of 1,000 sheets each; 1,500 sheets re-scored and normalised in under 10 s locally. Estimate for 3 lakh: a few minutes with 4 scoring workers (bounded by Postgres inserts). While it runs, the old revision stays live.

## 4. How marks and money stay correct

- **Money**: the gateway status query is the truth. One unresolved order at a time per fee/objection. Refund rows keyed by idempotency key (PK), sent to the gateway with the same key. Hourly reconciliation report (to build): our captures and refunds vs. the gateway's settlement file.
- **Marks**: scores are keyed `(sheet, key version)`. Normalisation is fingerprinted by its inputs. Result revisions are immutable and hash-checked (`INV7.revisions-immutable`). Every row traces to sheet serial, image, key version and normalisation version. Publication is gated on "every shift closed, final key, every sheet scored".
- **Continuous checks**: `GET /api/<service>/admin/invariants` runs every service's invariant SQL. In production, a scheduled job calls them every 5 minutes and alerts on any `ok:false`.

## 5. Monitoring and alerts

Everything logs JSON (pino) with `component` and `traceId`. One trace ID can be followed from the HTTP request through outbox rows, broker messages and every consumer's logs (`grep <traceId>`). In production: ship logs to CloudWatch/Loki and add OpenTelemetry spans.

| Signal | Source | Alert when |
|---|---|---|
| Dead-lettered message | `ALERT dead-letter` log, `GET /admin/alerts` | any (page on-call) |
| Corrupt sheet image / sheet conflict | `ALERT corrupt-sheet-image`, `sheet-conflict` | any (scanning desk) |
| Department unreachable | `ALERT department-unreachable` | 5 / 20 / 100 attempts |
| Re-scoring stalled | `ALERT rescore-stalled` | 10 min without progress |
| Queue depth / consumers | `GET /admin/queues`, RabbitMQ metrics | depth rising for 10 min with consumers = 0, or DLQ > 0 |
| Outbox lag | `GET /admin/outbox` | unpublished > 10,000 or oldest > 60 s |
| Pending payments | `reg.payment_attempts` open > 30 min | > 100 |
| Invariants | `/admin/invariants` | any `ok:false` (page) |
| Lookup latency / errors | gateway/ALB metrics | p99 > 500 ms or 5xx > 0.5% |
| SMS receipts | ledger: `unconfirmed` share | > 5% (vendor degrading) |

## 6. Rough monthly cost (AWS ap-south-1, on-demand, approximate)

| Item | Steady month | Notes |
|---|---:|---|
| App containers (2 × 2 vCPU baseline) | $120 | Fargate/EC2; burst days add < $30 |
| PostgreSQL Multi-AZ (db.m6g.large) | $260 | |
| Redis (cache.r6g.large + replica) | $300 | |
| RabbitMQ (Amazon MQ mq.m5.large, single) | $200 | 3-node cluster ≈ $600 |
| S3 + CDN | $20 | ~200 GB images/year, 9 lakh × 40 KB PDFs |
| Load balancer, logs, monitoring | $80 | |
| **Infrastructure total** | **≈ $1,000/month** | ≈ ₹85,000 |
| SMS (9 lakh per blast) | per blast | depends on the DLT/SMS contract; **check current vendor pricing** |
| WhatsApp (9 lakh utility messages) | per blast | per-message pricing by Meta/BSP; **check current pricing** |

Messaging per blast will probably cost more than a month of infrastructure, which is why channel choice (C8) is a board decision.

## 7. Production timers

| Setting | Demo (compose) | Production |
|---|---|---|
| `SMS_RECEIPT_TIMEOUT_MS` | 8,000 | 120,000 |
| `PENDING_PAYMENT_RECHECK_MS` | 3,000 | 30,000 |
| `SMS_SEND_RATE_PER_SEC` | 90 | 90 (vendor limit 100) |
| `ALLOW_RESET` | true | **false** |
| `AUTH_SECRET`, `GATEWAY_CALLBACK_SECRET` | dev values | secrets manager |
