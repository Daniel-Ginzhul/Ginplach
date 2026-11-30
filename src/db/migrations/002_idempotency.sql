-- Partner API idempotency: a retried POST with the same Idempotency-Key gets the first response
-- back instead of running again. Keys are per bank and kept for 7 days.
CREATE TABLE idempotency_keys (
  tenant_id     UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  key           TEXT NOT NULL,
  request_hash  TEXT NOT NULL,
  status_code   INTEGER,                 -- NULL while the first request is still running
  response      JSONB,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, key)
);
CREATE INDEX idempotency_keys_created ON idempotency_keys (created_at);
