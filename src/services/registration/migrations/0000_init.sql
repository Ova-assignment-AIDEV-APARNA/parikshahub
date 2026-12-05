CREATE TABLE reg.applicants (
  id text PRIMARY KEY,
  name text NOT NULL,
  dob date NOT NULL,
  phone text NOT NULL,
  district_prefs text[] NOT NULL CHECK (array_length(district_prefs, 1) = 3),
  ground_floor boolean NOT NULL DEFAULT false,
  scribe boolean NOT NULL DEFAULT false,
  applied_at timestamptz NOT NULL,
  fee_waiver boolean NOT NULL DEFAULT false,
  photo_key text,
  photo_version int NOT NULL DEFAULT 1,
  status text NOT NULL DEFAULT 'registered' CHECK (status IN ('registered', 'eligible'))
);
--> statement-breakpoint
CREATE SEQUENCE reg.applicant_seq;
--> statement-breakpoint
CREATE TABLE reg.payment_attempts (
  order_id text PRIMARY KEY,
  purpose text NOT NULL CHECK (purpose IN ('EXAM_FEE', 'OBJECTION')),
  ref_id text NOT NULL,
  applicant_id text NOT NULL,
  attempt_no int NOT NULL,
  amount int NOT NULL,
  status text NOT NULL CHECK (status IN ('created', 'pending', 'captured', 'failed')),
  txn_id text UNIQUE,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  UNIQUE (purpose, ref_id, attempt_no)
);
--> statement-breakpoint
CREATE INDEX attempts_open ON reg.payment_attempts (updated_at) WHERE status IN ('created', 'pending');
--> statement-breakpoint
CREATE TABLE reg.gateway_callbacks (
  id bigserial PRIMARY KEY,
  order_id text NOT NULL,
  payload jsonb NOT NULL,
  received_at timestamptz NOT NULL
);
--> statement-breakpoint
CREATE TABLE reg.objections (
  id text PRIMARY KEY,
  applicant_id text NOT NULL,
  shift text NOT NULL,
  question int NOT NULL CHECK (question BETWEEN 1 AND 150),
  claimed text NOT NULL CHECK (claimed IN ('A', 'B', 'C', 'D')),
  status text NOT NULL CHECK (status IN ('awaiting_payment', 'filed', 'upheld', 'rejected')),
  decided_key_version int,
  created_at timestamptz NOT NULL,
  UNIQUE (applicant_id, shift, question)
);
--> statement-breakpoint
CREATE TABLE reg.closed_objection_windows (
  shift text PRIMARY KEY,
  closed_at timestamptz NOT NULL
);
--> statement-breakpoint
-- One row per refund obligation. The primary key IS the idempotency key, so an
-- obligation can be recorded at most once: OBJ-<objectionId> or DUP-<txnId>.
CREATE TABLE reg.refunds (
  idempotency_key text PRIMARY KEY,
  txn_id text NOT NULL,
  applicant_id text NOT NULL,
  amount int NOT NULL,
  reason text NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'done')),
  gateway_refund_id text,
  created_at timestamptz NOT NULL,
  done_at timestamptz
);
--> statement-breakpoint
CREATE TABLE reg.outbox (
  seq bigserial PRIMARY KEY,
  id uuid NOT NULL,
  exchange text NOT NULL,
  routing_key text NOT NULL,
  envelope jsonb NOT NULL,
  priority int NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  published_at timestamptz
);
--> statement-breakpoint
CREATE INDEX outbox_unpublished ON reg.outbox (seq) WHERE published_at IS NULL;
--> statement-breakpoint
CREATE TABLE reg.inbox (
  consumer text NOT NULL,
  event_id uuid NOT NULL,
  processed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (consumer, event_id)
);
