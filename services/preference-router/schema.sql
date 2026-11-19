-- preference-router zotëron: preferences (ADR-005)

CREATE TABLE IF NOT EXISTS preferences (
  recipient_id text PRIMARY KEY,
  channels     jsonb NOT NULL,
  quiet_hours  jsonb,
  updated_at   timestamptz NOT NULL DEFAULT now()
);
