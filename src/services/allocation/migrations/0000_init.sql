CREATE TABLE alloc.candidates (
  applicant_id text PRIMARY KEY,
  name text NOT NULL,
  dob date NOT NULL,
  phone text NOT NULL,
  prefs text[] NOT NULL,
  applied_at timestamptz NOT NULL,
  ground_floor boolean NOT NULL,
  scribe boolean NOT NULL,
  photo_key text,
  photo_version int NOT NULL DEFAULT 1,
  updated_at timestamptz NOT NULL
);
--> statement-breakpoint
CREATE TABLE alloc.centres (
  id text PRIMARY KEY,
  district text NOT NULL,
  name text NOT NULL,
  seats_per_shift int NOT NULL CHECK (seats_per_shift BETWEEN 1 AND 1200),
  ground_floor_seats int NOT NULL CHECK (ground_floor_seats BETWEEN 0 AND seats_per_shift),
  scribe_slots int NOT NULL DEFAULT 0,
  active boolean NOT NULL DEFAULT true,
  cancelled_at timestamptz,
  cancel_reason text
);
--> statement-breakpoint
-- Physical seats. A seat row exists only up to the centre's capacity, and an
-- assignment must reference a seat (FK) that nobody else holds (UNIQUE), so the
-- database itself makes overfilling impossible (invariant 2).
CREATE TABLE alloc.seats (
  centre_id text NOT NULL REFERENCES alloc.centres(id),
  shift text NOT NULL CHECK (shift IN ('S1', 'S2', 'S3')),
  seat_no int NOT NULL,
  ground_floor boolean NOT NULL,
  PRIMARY KEY (centre_id, shift, seat_no)
);
--> statement-breakpoint
CREATE TABLE alloc.runs (
  id serial PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('full', 'relocation')),
  input_hash text NOT NULL,
  output_hash text NOT NULL,
  candidates int NOT NULL,
  moved int NOT NULL DEFAULT 0,
  centre_id text,
  reason text,
  created_at timestamptz NOT NULL
);
--> statement-breakpoint
CREATE TABLE alloc.assignments (
  applicant_id text PRIMARY KEY REFERENCES alloc.candidates(applicant_id),
  centre_id text NOT NULL,
  shift text NOT NULL,
  seat_no int NOT NULL,
  run_id int NOT NULL REFERENCES alloc.runs(id),
  outside_preference boolean NOT NULL DEFAULT false,
  FOREIGN KEY (centre_id, shift, seat_no) REFERENCES alloc.seats(centre_id, shift, seat_no),
  UNIQUE (centre_id, shift, seat_no)
);
--> statement-breakpoint
-- Nobody can be seated at a cancelled centre, whatever the application code does.
CREATE FUNCTION alloc.assignment_centre_active() RETURNS trigger AS $$
BEGIN
  IF NOT (SELECT active FROM alloc.centres WHERE id = NEW.centre_id) THEN
    RAISE EXCEPTION 'centre % is not active', NEW.centre_id;
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER assignment_centre_active BEFORE INSERT OR UPDATE ON alloc.assignments
  FOR EACH ROW EXECUTE FUNCTION alloc.assignment_centre_active();
--> statement-breakpoint
CREATE TABLE alloc.assignment_history (
  run_id int NOT NULL REFERENCES alloc.runs(id),
  applicant_id text NOT NULL,
  centre_id text NOT NULL,
  shift text NOT NULL,
  seat_no int NOT NULL,
  PRIMARY KEY (run_id, applicant_id)
);
--> statement-breakpoint
CREATE TABLE alloc.admit_cards (
  card_id text PRIMARY KEY,
  applicant_id text NOT NULL,
  version int NOT NULL,
  centre_id text NOT NULL,
  shift text NOT NULL,
  seat_no int NOT NULL,
  photo_version int NOT NULL,
  release_seq bigint NOT NULL,
  status text NOT NULL CHECK (status IN ('pending', 'generated', 'invalid')),
  object_key text,
  created_at timestamptz NOT NULL,
  generated_at timestamptz,
  invalidated_at timestamptz,
  invalid_reason text,
  UNIQUE (applicant_id, version)
);
--> statement-breakpoint
-- At most one card per candidate may be valid (pending or generated) at a time.
CREATE UNIQUE INDEX one_live_card ON alloc.admit_cards (applicant_id) WHERE status <> 'invalid';
--> statement-breakpoint
CREATE SEQUENCE alloc.release_seq;
--> statement-breakpoint
CREATE TABLE alloc.release_state (
  id int PRIMARY KEY CHECK (id = 1),
  released_at timestamptz NOT NULL
);
--> statement-breakpoint
CREATE TABLE alloc.outbox (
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
CREATE INDEX outbox_unpublished ON alloc.outbox (seq) WHERE published_at IS NULL;
--> statement-breakpoint
CREATE TABLE alloc.inbox (
  consumer text NOT NULL,
  event_id uuid NOT NULL,
  processed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (consumer, event_id)
);
