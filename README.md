# ParikshaHub

The exam platform for the (fictional) Saptagiri State Recruitment Board, from application to final selection: fees, centre allocation, admit cards, answer-sheet scanning, scoring, answer-key objections, result publication and notifications. It is built so the brief's ten invariants hold under retries, crashes, duplicates and reordering.

- **Live URL**: _TODO: add after deployment (see docs/operations.md §1)_
- **Video**: _TODO_

## One command

Requirements: Docker with Compose v2. Nothing else.

```bash
git clone <this repo> && cd parikshahub
docker compose up -d --build
```

This starts PostgreSQL, Redis, RabbitMQ, MinIO, all 6 services, 11 worker kinds, the simulators and the gateway. The `seed` container then runs a whole exam with **5,000 demo applicants**: allocation, admit cards, scanned sheets, provisional and revised keys, and a result published at the next minute (takes a few minutes; `docker compose logs -f seed`).

- UI and API: http://localhost:8080
- RabbitMQ console: http://localhost:15672 (pariksha / pariksha)
- MinIO console: http://localhost:9001 (minioadmin / minioadmin)

Change the size with `SEED_APPLICANTS=20000 docker compose up -d`.

## Demo logins

| Role | Login |
|---|---|
| Candidate | roll number + date of birth: `A0000001` / `1996-11-26`, `A0000002` / `1992-10-12`, `A0000003` / `1991-05-05` |
| Controller of examinations | `controller` / `controller123` |
| Subject expert | `expert` / `expert123` |
| Manual reviewer | `reviewer` / `reviewer123` |
| Finance | `finance` / `finance123` |
| Department | `D01` / `dept123` (also `D02`) |
| Admin (everything) | `admin` / `admin123` |

Candidates can also apply from the sign-in page. Paying goes through the simulated gateway.

## Tests, scenarios, load test

All of these run in the same image, against the running platform:

```bash
docker compose run --rm tools npm test                                     # unit + property tests (~10 s)
docker compose run --rm tools npm run scenario -- --scenario all --seed 42 # every scenario end to end, then every invariant
docker compose run --rm tools npm run scenario -- --scenario 1,7,10 --seed 42 --scale 2000
docker compose run --rm tools npm run test:integration                     # INV4 under random upload sequences (live)
docker compose run --rm tools npm run test:scenarios                       # the scenarios as vitest tests
docker compose run --rm tools npm run load -- --prepare --candidates 3000  # lookup load test -> load/results.md
```

⚠️ Scenarios **reset all data** before they run (they need `ALLOW_RESET=true`). Re-seed afterwards with `docker compose run --rm seed`.

The scenario runner is repeatable from `--seed`: same applicants, answers, faults and checks. It injects faults through documented interfaces only: simulator switches (`POST /faults`), the platform clock (`POST /api/<svc>/admin/clock`) and the chaos endpoint (`POST /api/<svc>/admin/chaos` kills or holds down any component).

## Scale, kill, restart

```bash
docker compose up -d --scale admitcard-worker=4 --scale omr-worker=3   # more copies of any worker
docker compose kill scoring-worker                                       # kill one component; the rest cope
docker compose start scoring-worker                                      # bring it back; it resumes from the queue
docker compose stop results-worker scoring-api                           # result lookups keep working
```

Every component is the same image with a different command (`node dist/src/main.js <component>`):

`registration-api registration-worker allocation-api allocation-worker admitcard-worker scanning-api ingest-worker omr-worker scoring-api scoring-worker results-api results-worker dept-dispatcher notification-api notification-worker sms-worker whatsapp-worker simulators gateway seed`

## Tracing

Every request, job and event carries one `traceId` (HTTP header `x-trace-id`, in every message envelope, in every log line):

```bash
docker compose logs --no-log-prefix | grep <traceId>
```

## Without Docker (development)

Needs Node 22, PostgreSQL 16, Redis, RabbitMQ and an S3-compatible store on default ports (see `src/platform/config.ts`):

```bash
npm ci && (cd web && npm ci && npm run build) && npm run build
scripts/local-stack.sh start      # every component as a supervised local process
npm run scenario -- --scenario all
scripts/local-stack.sh stop
```

## Documents

| Document | What's in it |
|---|---|
| [docs/solution.md](docs/solution.md) | Derived requirements, conflicts and decisions, architecture diagram, service boundaries, decision records, scenario table, known limitations, AI use |
| [docs/openapi.yaml](docs/openapi.yaml) | Every public, staff and department endpoint |
| [docs/events.md](docs/events.md) | Every event and queue: shapes, versions, producers, consumers, retry rules, department signature verification |
| [docs/operations.md](docs/operations.md) | Deployment, admit-card release and result-day numbers, what breaks first, monitoring, cost |
| [load/results.md](load/results.md) | Latest load-test output |

## Repository map

```
src/platform/   outbox, inbox, broker, envelope + versioning, clock, trace, auth, chaos, runtime
src/domain/     pure logic: allocation, scoring, normalisation, merit, payments, sheet format, demo data
src/services/   registration, allocation, scanning, scoring, results, notification (+ SQL migrations)
src/simulators/ payment gateway, SMS, WhatsApp, scanning hubs, department endpoints
scenarios/      scenario runner + the 18 scenarios
test/           unit, property, live integration and scenario tests
load/           lookup load test
web/            React + Vite UI
```
