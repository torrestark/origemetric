-- Migração 0005: segurança avançada, OAuth Meta, webhooks multi-gateway,
-- atribuição estendida (click IDs + identity stitch), diagnóstico e LGPD.

ALTER TABLE dashboards ADD COLUMN tax_rate_bps INTEGER NOT NULL DEFAULT 0;
ALTER TABLE dashboards ADD COLUMN custom_cost_cents INTEGER NOT NULL DEFAULT 0;
ALTER TABLE dashboards ADD COLUMN retention_days INTEGER NOT NULL DEFAULT 365;

ALTER TABLE touches ADD COLUMN fbclid TEXT;
ALTER TABLE touches ADD COLUMN gclid TEXT;
ALTER TABLE touches ADD COLUMN ttclid TEXT;
ALTER TABLE touches ADD COLUMN click_id TEXT;
ALTER TABLE touches ADD COLUMN fbp TEXT;
ALTER TABLE touches ADD COLUMN fbc TEXT;

ALTER TABLE orders ADD COLUMN unattributed_reason TEXT;
ALTER TABLE orders ADD COLUMN capi_status TEXT NOT NULL DEFAULT 'not_applicable';
ALTER TABLE orders ADD COLUMN refunded_at TEXT;

CREATE TABLE IF NOT EXISTS password_resets (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_password_resets_user ON password_resets(user_id);

CREATE TABLE IF NOT EXISTS rate_limits (
  bucket_key TEXT PRIMARY KEY,
  hits INTEGER NOT NULL DEFAULT 0,
  reset_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rate_limits_reset ON rate_limits(reset_at);

CREATE TABLE IF NOT EXISTS webhook_endpoints (
  id TEXT PRIMARY KEY,
  dashboard_id TEXT NOT NULL REFERENCES dashboards(id) ON DELETE CASCADE,
  gateway TEXT NOT NULL,
  name TEXT NOT NULL,
  secret_encrypted TEXT,
  active INTEGER NOT NULL DEFAULT 1,
  last_received_at TEXT,
  last_error TEXT,
  received_count INTEGER NOT NULL DEFAULT 0,
  error_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (dashboard_id, gateway)
);

CREATE TABLE IF NOT EXISTS webhook_logs (
  id TEXT PRIMARY KEY,
  dashboard_id TEXT NOT NULL REFERENCES dashboards(id) ON DELETE CASCADE,
  gateway TEXT NOT NULL,
  status_code INTEGER NOT NULL,
  action TEXT NOT NULL,
  external_order_id TEXT,
  error_code TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_webhook_logs_dash_created ON webhook_logs(dashboard_id, created_at DESC);

CREATE TABLE IF NOT EXISTS meta_oauth_states (
  state_hash TEXT PRIMARY KEY,
  dashboard_id TEXT NOT NULL REFERENCES dashboards(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  redirect_uri TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS meta_connections (
  id TEXT PRIMARY KEY,
  dashboard_id TEXT NOT NULL REFERENCES dashboards(id) ON DELETE CASCADE,
  meta_user_id TEXT,
  meta_user_name TEXT,
  auth_mode TEXT NOT NULL DEFAULT 'oauth',
  access_token_encrypted TEXT NOT NULL,
  token_expires_at TEXT,
  scopes TEXT,
  discovered_accounts_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (dashboard_id)
);

CREATE TABLE IF NOT EXISTS visitor_identities (
  dashboard_id TEXT NOT NULL REFERENCES dashboards(id) ON DELETE CASCADE,
  identity_hash TEXT NOT NULL,
  identity_type TEXT NOT NULL CHECK (identity_type IN ('email','phone')),
  visitor_id TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (dashboard_id, identity_type, identity_hash)
);

CREATE INDEX IF NOT EXISTS idx_orders_dash_created_status ON orders(dashboard_id, created_at, status);
CREATE INDEX IF NOT EXISTS idx_spend_dash_date_platform ON spend_daily(dashboard_id, date, platform);
CREATE INDEX IF NOT EXISTS idx_jobs_dash_created ON jobs(dashboard_id, created_at DESC);
