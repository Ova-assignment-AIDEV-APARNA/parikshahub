CREATE TABLE scan.uploads (
  id uuid PRIMARY KEY,
  hub_id text NOT NULL,
  batch_id text NOT NULL,
  total_bytes bigint NOT NULL,
  chunk_size int NOT NULL,
  sha256 text NOT NULL,
  status text NOT NULL CHECK (status IN ('receiving', 'complete', 'ingested', 'failed')),
  sheet_count int,
  created_at timestamptz NOT NULL,
  completed_at timestamptz,
  UNIQUE (hub_id, batch_id)
);
--> statement-breakpoint
CREATE TABLE scan.upload_chunks (
  upload_id uuid NOT NULL REFERENCES scan.uploads(id),
  idx int NOT NULL,
  sha256 text NOT NULL,
  size int NOT NULL,
  PRIMARY KEY (upload_id, idx)
);
--> statement-breakpoint
-- Every distinct image ever received, keyed by content hash. An image that
-- arrives twice (same batch uploaded twice, or in two batches) is one row.
CREATE TABLE scan.raw_images (
  image_sha text PRIMARY KEY,
  upload_id uuid NOT NULL,
  idx int NOT NULL,
  status text NOT NULL CHECK (status IN ('pending', 'decoded', 'corrupt', 'resolved')),
  error text,
  created_at timestamptz NOT NULL,
  decoded_at timestamptz
);
--> statement-breakpoint
-- One row per physical answer sheet (pre-printed serial).
CREATE TABLE scan.sheets (
  serial text PRIMARY KEY,
  image_sha text NOT NULL REFERENCES scan.raw_images(image_sha),
  applicant_id text NOT NULL,
  shift text NOT NULL,
  centre_id text NOT NULL,
  bubbles text NOT NULL,
  source text NOT NULL DEFAULT 'omr',
  status text NOT NULL CHECK (status IN ('review', 'awaiting_attendance', 'released', 'flagged_absent', 'after_close')),
  reviewed_by text,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX one_sheet_per_candidate_shift ON scan.sheets (applicant_id, shift);
--> statement-breakpoint
CREATE TABLE scan.sheet_conflicts (
  id bigserial PRIMARY KEY,
  serial text,
  image_sha text NOT NULL,
  reason text NOT NULL,
  detected_at timestamptz NOT NULL
);
--> statement-breakpoint
CREATE TABLE scan.attendance (
  applicant_id text NOT NULL,
  shift text NOT NULL,
  centre_id text NOT NULL,
  present boolean NOT NULL,
  seq int NOT NULL,
  received_at timestamptz NOT NULL,
  PRIMARY KEY (applicant_id, shift)
);
--> statement-breakpoint
CREATE TABLE scan.shift_closures (
  shift text PRIMARY KEY,
  closed_at timestamptz NOT NULL,
  sheet_count int NOT NULL,
  serials_hash text NOT NULL
);
--> statement-breakpoint
CREATE TABLE scan.outbox (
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
CREATE INDEX outbox_unpublished ON scan.outbox (seq) WHERE published_at IS NULL;
--> statement-breakpoint
CREATE TABLE scan.inbox (
  consumer text NOT NULL,
  event_id uuid NOT NULL,
  processed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (consumer, event_id)
);
