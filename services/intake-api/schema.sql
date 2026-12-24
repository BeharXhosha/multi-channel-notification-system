-- intake-api zotëron: notification_requests, idempotency_keys, outbox (ADR-004, ADR-005)

CREATE TABLE IF NOT EXISTS notification_requests (
  notification_id uuid PRIMARY KEY,
  app_id          text NOT NULL,
  recipient_id    text NOT NULL,
  type            text NOT NULL,
  priority        text NOT NULL DEFAULT 'normal',
  payload         jsonb NOT NULL,
  accepted_at     timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS idempotency_keys (
  key             text PRIMARY KEY,
  request_hash    text NOT NULL,
  notification_id uuid NOT NULL,
  response        jsonb NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS outbox (
  id           text PRIMARY KEY,           -- = event_id i ngjarjes
  topic        text NOT NULL,              -- stream-i i Redis
  payload      jsonb NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT clock_timestamp(),
  published_at timestamptz
);

CREATE INDEX IF NOT EXISTS outbox_unpublished ON outbox (created_at) WHERE published_at IS NULL;

-- F5: traceparent (W3C) i kërkesës HTTP që krijoi rreshtin; relay-i e vë në mesazhin e stream-it,
-- që gjurma në Jaeger të vazhdojë nga POST /v1/notifications deri te dërgimi.
ALTER TABLE outbox ADD COLUMN IF NOT EXISTS traceparent text;
