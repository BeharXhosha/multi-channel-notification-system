-- dlq-audit zotëron: dead_letters, audit_log, processed_events (ADR-005)

CREATE TABLE IF NOT EXISTS processed_events (
  event_id     text PRIMARY KEY,
  processed_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS dead_letters (
  delivery_id     text PRIMARY KEY,
  notification_id uuid NOT NULL,
  channel         text NOT NULL,
  reason          text NOT NULL,
  last_error      text,
  attempt         integer NOT NULL,
  recipient_id    text NOT NULL,
  type            text,
  payload         jsonb NOT NULL,
  dead_at         timestamptz NOT NULL,
  redriven_at     timestamptz,
  redrive_count   integer NOT NULL DEFAULT 0
);

-- append-only: shërbimi vetëm shton rreshta
CREATE TABLE IF NOT EXISTS audit_log (
  id              bigserial PRIMARY KEY,
  event_id        text NOT NULL UNIQUE,
  notification_id uuid NOT NULL,
  delivery_id     text,
  state           text NOT NULL,
  detail          text,
  occurred_at     timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS audit_log_notification ON audit_log (notification_id, occurred_at);
