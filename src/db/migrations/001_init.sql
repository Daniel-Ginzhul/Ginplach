-- Ginplach core schema.
-- Money in Turkish lira is stored in kuruş (1/100 lira) as BIGINT.
-- Wallet units (NUMERIC(24,8)): lira for TRY, dollars for USD, grams for gold (XAU),
-- tokens for USDC and BENJI (both on Stellar, both modelled in sandbox only).

CREATE TABLE tenants (
  id                 UUID PRIMARY KEY,
  slug               TEXT NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$'),
  name               TEXT NOT NULL,
  tagline            TEXT NOT NULL DEFAULT 'Spare change, saved in gold.',
  logo_url           TEXT,
  color_primary      TEXT NOT NULL DEFAULT '#9A6B12',
  color_ink          TEXT NOT NULL DEFAULT '#1C1B18',
  color_paper        TEXT NOT NULL DEFAULT '#F3EEE4',
  custom_domain      TEXT UNIQUE,
  support_email      TEXT,
  min_purchase_kurus BIGINT NOT NULL DEFAULT 2500 CHECK (min_purchase_kurus >= 100),
  spread_bps         INTEGER NOT NULL DEFAULT 50 CHECK (spread_bps BETWEEN 0 AND 500),
  default_round_to   INTEGER NOT NULL DEFAULT 500,
  assets_enabled     TEXT[] NOT NULL DEFAULT ARRAY['XAU','USD','USDC','BENJI'],
  data_region        TEXT NOT NULL DEFAULT 'eu-central',
  is_platform        BOOLEAN NOT NULL DEFAULT FALSE,
  status             TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended')),
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE users (
  id             UUID PRIMARY KEY,
  tenant_id      UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  email          TEXT NOT NULL,
  full_name      TEXT NOT NULL DEFAULT '',
  phone          TEXT,
  password_hash  TEXT,
  role           TEXT NOT NULL DEFAULT 'customer' CHECK (role IN ('customer','partner_admin')),
  is_operator    BOOLEAN NOT NULL DEFAULT FALSE,
  external_ref   TEXT,
  onboarded_at   TIMESTAMPTZ,
  last_login_at  TIMESTAMPTZ,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX users_tenant_email ON users (tenant_id, lower(email));
CREATE UNIQUE INDEX users_tenant_external ON users (tenant_id, external_ref) WHERE external_ref IS NOT NULL;

CREATE TABLE sessions (
  id          TEXT PRIMARY KEY,           -- sha256 of the cookie token
  user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  csrf_token  TEXT NOT NULL,
  flash       JSONB,
  ip          TEXT,
  user_agent  TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at  TIMESTAMPTZ NOT NULL
);
CREATE INDEX sessions_user ON sessions (user_id);

CREATE TABLE password_resets (
  id          TEXT PRIMARY KEY,           -- sha256 of the token
  user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_by  UUID REFERENCES users(id) ON DELETE SET NULL,
  expires_at  TIMESTAMPTZ NOT NULL,
  used_at     TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE transactions (
  id            UUID PRIMARY KEY,
  tenant_id     UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id       UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  external_id   TEXT NOT NULL,
  amount_kurus  BIGINT NOT NULL,          -- positive = spend, negative = refund
  merchant      TEXT NOT NULL,
  category      TEXT NOT NULL DEFAULT 'other',
  occurred_at   TIMESTAMPTZ NOT NULL,
  origin        TEXT NOT NULL CHECK (origin IN ('api','csv')),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, external_id)
);
CREATE INDEX transactions_user_time ON transactions (user_id, occurred_at DESC);

CREATE TABLE savings_rules (
  id                 UUID PRIMARY KEY,
  user_id            UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind               TEXT NOT NULL CHECK (kind IN ('roundup','recurring')),
  asset              TEXT NOT NULL CHECK (asset IN ('XAU','USD','USDC','BENJI')),
  round_to_kurus     INTEGER,
  multiplier         INTEGER NOT NULL DEFAULT 1 CHECK (multiplier BETWEEN 1 AND 10),
  monthly_cap_kurus  BIGINT,
  amount_kurus       BIGINT,
  frequency          TEXT CHECK (frequency IN ('weekly','monthly')),
  day_of_week        INTEGER CHECK (day_of_week BETWEEN 0 AND 6),
  day_of_month       INTEGER CHECK (day_of_month BETWEEN 1 AND 28),
  next_run_at        TIMESTAMPTZ,
  starts_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  status             TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused')),
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((kind = 'roundup' AND round_to_kurus IS NOT NULL)
      OR (kind = 'recurring' AND amount_kurus IS NOT NULL AND frequency IS NOT NULL))
);
CREATE INDEX savings_rules_user ON savings_rules (user_id);
CREATE INDEX savings_rules_due ON savings_rules (next_run_at) WHERE kind = 'recurring' AND status = 'active';

CREATE TABLE prices (
  id           BIGSERIAL PRIMARY KEY,
  asset        TEXT NOT NULL CHECK (asset IN ('TRY','USD','XAU','USDC','BENJI')),
  usd_per_unit NUMERIC(24,10) NOT NULL,    -- dollars per unit (per gram for gold, per lira for TRY)
  source       TEXT NOT NULL,
  is_reference BOOLEAN NOT NULL DEFAULT FALSE,
  fetched_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX prices_asset_time ON prices (asset, fetched_at DESC);

-- Every money movement the customer sees: deposits, withdrawals, conversions, automatic saves.
CREATE TABLE operations (
  id            UUID PRIMARY KEY,
  user_id       UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type          TEXT NOT NULL CHECK (type IN ('deposit','withdrawal','conversion','auto_save')),
  from_asset    TEXT,
  from_units    NUMERIC(24,8),
  to_asset      TEXT,
  to_units      NUMERIC(24,8),
  fee_units     NUMERIC(24,8) NOT NULL DEFAULT 0,   -- charged in from_asset
  rate          NUMERIC(24,10),                     -- to_units per from_unit before fee
  prices        JSONB,                              -- price snapshot used
  source        TEXT NOT NULL DEFAULT 'app' CHECK (source IN ('app','api','system')),
  note          TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX operations_user_time ON operations (user_id, created_at DESC);

-- Append-only ledger. A wallet balance is the sum of its entries.
CREATE TABLE ledger_entries (
  id            BIGSERIAL PRIMARY KEY,
  user_id       UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  operation_id  UUID NOT NULL REFERENCES operations(id) ON DELETE CASCADE,
  asset         TEXT NOT NULL CHECK (asset IN ('TRY','USD','XAU','USDC','BENJI')),
  units         NUMERIC(24,8) NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX ledger_user_asset ON ledger_entries (user_id, asset);

CREATE TABLE contributions (
  id              UUID PRIMARY KEY,
  user_id         UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  rule_id         UUID REFERENCES savings_rules(id) ON DELETE SET NULL,
  transaction_id  UUID REFERENCES transactions(id) ON DELETE CASCADE,
  kind            TEXT NOT NULL CHECK (kind IN ('roundup','recurring','one_off')),
  asset           TEXT NOT NULL CHECK (asset IN ('XAU','USD','USDC','BENJI')),
  amount_kurus    BIGINT NOT NULL CHECK (amount_kurus > 0),
  status          TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','invested','cancelled')),
  operation_id    UUID REFERENCES operations(id),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX contributions_rule_txn ON contributions (rule_id, transaction_id) WHERE transaction_id IS NOT NULL;
CREATE INDEX contributions_user_status ON contributions (user_id, status);

CREATE TABLE goals (
  id            UUID PRIMARY KEY,
  user_id       UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name          TEXT NOT NULL,
  asset         TEXT NOT NULL CHECK (asset IN ('XAU','USD','USDC','BENJI')),
  target_units  NUMERIC(24,8) NOT NULL CHECK (target_units > 0),
  target_date   DATE,
  reached_at    TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE api_keys (
  id            UUID PRIMARY KEY,
  tenant_id     UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name          TEXT NOT NULL,
  prefix        TEXT NOT NULL,
  key_hash      TEXT NOT NULL UNIQUE,
  last_used_at  TIMESTAMPTZ,
  revoked_at    TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE webhook_endpoints (
  id          UUID PRIMARY KEY,
  tenant_id   UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  url         TEXT NOT NULL,
  secret      TEXT NOT NULL,
  events      TEXT[] NOT NULL DEFAULT ARRAY['*'],
  status      TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled')),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE webhook_deliveries (
  id               UUID PRIMARY KEY,
  tenant_id        UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  endpoint_id      UUID NOT NULL REFERENCES webhook_endpoints(id) ON DELETE CASCADE,
  event_id         UUID NOT NULL,
  event_type       TEXT NOT NULL,
  payload          JSONB NOT NULL,
  status           TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','delivered','failed')),
  attempts         INTEGER NOT NULL DEFAULT 0,
  next_attempt_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_status_code INTEGER,
  last_error       TEXT,
  delivered_at     TIMESTAMPTZ,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX webhook_deliveries_due ON webhook_deliveries (next_attempt_at) WHERE status = 'pending';
CREATE INDEX webhook_deliveries_tenant ON webhook_deliveries (tenant_id, created_at DESC);

CREATE TABLE audit_log (
  id          BIGSERIAL PRIMARY KEY,
  tenant_id   UUID REFERENCES tenants(id) ON DELETE CASCADE,
  user_id     UUID REFERENCES users(id) ON DELETE SET NULL,
  actor       TEXT NOT NULL,               -- customer | partner | api | system | operator
  action      TEXT NOT NULL,
  detail      JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX audit_log_tenant_time ON audit_log (tenant_id, created_at DESC);
