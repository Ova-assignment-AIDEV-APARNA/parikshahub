CREATE TABLE notif.recipients (
  applicant_id text PRIMARY KEY,
  name text NOT NULL,
  phone text NOT NULL
);
--> statement-breakpoint
-- The delivery ledger. (key, channel) is unique, so the same notification can
-- be sent at most once per channel (invariant 9). Fallback to another channel
-- is a new row for the same key.
CREATE TABLE notif.notifications (
  key text NOT NULL,
  channel text NOT NULL CHECK (channel IN ('sms', 'whatsapp')),
  applicant_id text NOT NULL,
  template text NOT NULL,
  body text NOT NULL,
  status text NOT NULL CHECK (status IN ('queued', 'sent', 'delivered', 'unconfirmed', 'failed')),
  vendor_msg_id text,
  attempts int NOT NULL DEFAULT 0,
  last_error text,
  created_at timestamptz NOT NULL,
  sent_at timestamptz,
  delivered_at timestamptz,
  PRIMARY KEY (key, channel)
);
--> statement-breakpoint
CREATE INDEX notif_sent_unconfirmed ON notif.notifications (sent_at) WHERE status = 'sent' AND channel = 'sms';
--> statement-breakpoint
CREATE INDEX notif_applicant ON notif.notifications (applicant_id);
--> statement-breakpoint
CREATE TABLE notif.outbox (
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
CREATE INDEX outbox_unpublished ON notif.outbox (seq) WHERE published_at IS NULL;
--> statement-breakpoint
CREATE TABLE notif.inbox (
  consumer text NOT NULL,
  event_id uuid NOT NULL,
  processed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (consumer, event_id)
);
