-- Answer keys are versioned DATA. A new version never overwrites an old one.
CREATE TABLE score.answer_keys (
  shift text NOT NULL,
  version int NOT NULL,
  final boolean NOT NULL,
  entries jsonb NOT NULL,
  reason text NOT NULL,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL,
  PRIMARY KEY (shift, version)
);
--> statement-breakpoint
CREATE TABLE score.sheets (
  serial text PRIMARY KEY,
  applicant_id text NOT NULL,
  shift text NOT NULL,
  responses text NOT NULL,
  image_key text NOT NULL,
  image_sha text NOT NULL,
  source text NOT NULL,
  voided boolean NOT NULL DEFAULT false,
  received_at timestamptz NOT NULL
);
--> statement-breakpoint
CREATE INDEX sheets_shift ON score.sheets (shift);
--> statement-breakpoint
-- A sheet is scored at most once per key version (invariant 4).
CREATE TABLE score.scores (
  serial text NOT NULL REFERENCES score.sheets(serial),
  key_version int NOT NULL,
  raw numeric(7, 2) NOT NULL,
  correct int NOT NULL,
  wrong int NOT NULL,
  blank int NOT NULL,
  dropped int NOT NULL,
  scored_at timestamptz NOT NULL,
  PRIMARY KEY (serial, key_version)
);
--> statement-breakpoint
CREATE TABLE score.shift_closures (
  shift text PRIMARY KEY,
  sheet_count int NOT NULL,
  serials_hash text NOT NULL,
  closed_at timestamptz NOT NULL
);
--> statement-breakpoint
-- Normalisation runs are versioned data too. `fingerprint` identifies the
-- exact inputs, so the same inputs never produce two versions.
CREATE TABLE score.normalisations (
  version serial PRIMARY KEY,
  fingerprint text NOT NULL UNIQUE,
  key_versions jsonb NOT NULL,
  params jsonb NOT NULL,
  method text NOT NULL,
  snapshot_key text,
  snapshot_sha text,
  candidates int,
  reason text NOT NULL,
  created_at timestamptz NOT NULL
);
--> statement-breakpoint
CREATE TABLE score.outbox (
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
CREATE INDEX outbox_unpublished ON score.outbox (seq) WHERE published_at IS NULL;
--> statement-breakpoint
CREATE TABLE score.inbox (
  consumer text NOT NULL,
  event_id uuid NOT NULL,
  processed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (consumer, event_id)
);
