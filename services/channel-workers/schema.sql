-- channel-workers zotëron: delivery_ledger (ADR-002, ADR-005)
-- Çelësi unik (notification_id, channel) = delivery_id. Rezervohet PARA thirrjes te ofruesi.
-- Ky libër luan rolin e processed_events për ngjarjet delivery.<channel>.

CREATE TABLE IF NOT EXISTS delivery_ledger (
  delivery_id     text PRIMARY KEY,                 -- {notification_id}:{channel}
  notification_id uuid NOT NULL,
  channel         text NOT NULL CHECK (channel IN ('email', 'sms', 'push')),
  state           text NOT NULL CHECK (state IN ('SENDING', 'SENT', 'FAILED')),
  attempt         integer NOT NULL DEFAULT 1,
  provider_ref    text,
  last_error      text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (notification_id, channel)
);
