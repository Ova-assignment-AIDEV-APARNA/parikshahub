CREATE TABLE results.candidates (
  applicant_id text PRIMARY KEY,
  name text NOT NULL,
  dob date NOT NULL
);
--> statement-breakpoint
CREATE TABLE results.departments (
  id text PRIMARY KEY,
  name text NOT NULL,
  vacancies int NOT NULL,
  endpoint_url text NOT NULL,
  secret text NOT NULL
);
--> statement-breakpoint
-- A revision is immutable once created. Corrections create a new revision.
CREATE TABLE results.revisions (
  revision int PRIMARY KEY,
  norm_version int NOT NULL UNIQUE,
  snapshot_key text NOT NULL,
  snapshot_sha text NOT NULL,
  merit_hash text NOT NULL,
  candidates int NOT NULL,
  reason text NOT NULL,
  status text NOT NULL CHECK (status IN ('staged', 'scheduled', 'live', 'superseded')),
  publish_at timestamptz,
  published_at timestamptz,
  created_at timestamptz NOT NULL
);
--> statement-breakpoint
CREATE TABLE results.result_rows (
  revision int NOT NULL REFERENCES results.revisions(revision),
  applicant_id text NOT NULL,
  rank int NOT NULL,
  normalised numeric(8, 2) NOT NULL,
  raw numeric(7, 2) NOT NULL,
  correct int NOT NULL,
  wrong int NOT NULL,
  blank int NOT NULL,
  shift text NOT NULL,
  serial text NOT NULL,
  key_version int NOT NULL,
  norm_version int NOT NULL,
  image_key text NOT NULL,
  provisional_raw numeric(7, 2),
  key_changes jsonb NOT NULL,
  dept_id text,
  PRIMARY KEY (revision, applicant_id),
  UNIQUE (revision, rank)
);
--> statement-breakpoint
CREATE TABLE results.candidate_changes (
  revision int NOT NULL,
  applicant_id text NOT NULL,
  prev_revision int NOT NULL,
  before jsonb,
  after jsonb,
  reason text NOT NULL,
  PRIMARY KEY (revision, applicant_id)
);
--> statement-breakpoint
-- Per-department ordered feed. delivery_key makes each notification unique.
CREATE TABLE results.dept_deliveries (
  id bigserial PRIMARY KEY,
  dept_id text NOT NULL,
  delivery_key text NOT NULL UNIQUE,
  payload jsonb NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'delivered')),
  attempts int NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL,
  last_error text,
  created_at timestamptz NOT NULL,
  delivered_at timestamptz
);
--> statement-breakpoint
CREATE INDEX dept_pending ON results.dept_deliveries (dept_id, id) WHERE status = 'pending';
--> statement-breakpoint
CREATE TABLE results.outbox (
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
CREATE INDEX outbox_unpublished ON results.outbox (seq) WHERE published_at IS NULL;
--> statement-breakpoint
CREATE INDEX outbox_routing ON results.outbox (routing_key);
--> statement-breakpoint
CREATE TABLE results.inbox (
  consumer text NOT NULL,
  event_id uuid NOT NULL,
  processed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (consumer, event_id)
);
