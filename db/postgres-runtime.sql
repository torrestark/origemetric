-- Runtime schema for clean PostgreSQL installations (v0.4.0).
-- DATABASE.sql preserves the long-term reference design.
-- Money in cents (BIGINT on PostgreSQL), timestamps ISO-8601 UTC (TEXT), UUID ids (TEXT).
CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL, name TEXT, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS account_members (
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('owner','admin','member','viewer')),
  created_at TEXT NOT NULL, PRIMARY KEY (account_id, user_id)
);
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE, expires_at TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
CREATE TABLE IF NOT EXISTS dashboards (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  name TEXT NOT NULL, currency TEXT NOT NULL DEFAULT 'BRL',
  timezone TEXT NOT NULL DEFAULT 'America/Sao_Paulo',
  attribution_window_days INTEGER NOT NULL DEFAULT 30,
  public_key TEXT NOT NULL UNIQUE,
  tax_rate_bps INTEGER NOT NULL DEFAULT 0,
  custom_cost_cents BIGINT NOT NULL DEFAULT 0,
  retention_days INTEGER NOT NULL DEFAULT 365,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_dashboards_account ON dashboards(account_id);
CREATE TABLE IF NOT EXISTS api_tokens (
  id TEXT PRIMARY KEY,
  dashboard_id TEXT NOT NULL REFERENCES dashboards(id) ON DELETE CASCADE,
  name TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE,
  scopes TEXT NOT NULL DEFAULT 'orders:write',
  last_used_at TEXT, revoked_at TEXT, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS ad_accounts (
  id TEXT PRIMARY KEY,
  dashboard_id TEXT NOT NULL REFERENCES dashboards(id) ON DELETE CASCADE,
  platform TEXT NOT NULL CHECK (platform IN ('meta','google','tiktok','kwai','taboola')),
  external_id TEXT NOT NULL, name TEXT, currency TEXT,
  access_token_encrypted TEXT, status TEXT NOT NULL DEFAULT 'connected',
  created_at TEXT NOT NULL, UNIQUE (dashboard_id, platform, external_id)
);
CREATE TABLE IF NOT EXISTS visitors (
  id TEXT PRIMARY KEY,
  dashboard_id TEXT NOT NULL REFERENCES dashboards(id) ON DELETE CASCADE,
  visitor_id TEXT NOT NULL, first_seen_at TEXT NOT NULL, last_seen_at TEXT NOT NULL,
  UNIQUE (dashboard_id, visitor_id)
);
CREATE TABLE IF NOT EXISTS touches (
  id TEXT PRIMARY KEY,
  dashboard_id TEXT NOT NULL REFERENCES dashboards(id) ON DELETE CASCADE,
  visitor_id TEXT NOT NULL, occurred_at TEXT NOT NULL,
  utm_source TEXT, utm_campaign TEXT, utm_medium TEXT, utm_content TEXT, utm_term TEXT,
  src TEXT, sck TEXT, xcod TEXT, landing_url TEXT, referrer TEXT,
  fbclid TEXT, gclid TEXT, ttclid TEXT, click_id TEXT, fbp TEXT, fbc TEXT
);
CREATE INDEX IF NOT EXISTS idx_touches_visitor ON touches(dashboard_id, visitor_id, occurred_at DESC);
CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  dashboard_id TEXT NOT NULL REFERENCES dashboards(id) ON DELETE CASCADE,
  event_id TEXT NOT NULL, event_name TEXT NOT NULL, occurred_at TEXT NOT NULL,
  visitor_id TEXT, value_cents BIGINT, currency TEXT,
  utm_source TEXT, utm_campaign TEXT, utm_medium TEXT, utm_content TEXT, utm_term TEXT,
  payload_json TEXT, created_at TEXT NOT NULL,
  UNIQUE (dashboard_id, event_name, event_id)
);
CREATE INDEX IF NOT EXISTS idx_events_dash_time ON events(dashboard_id, occurred_at);
CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY,
  dashboard_id TEXT NOT NULL REFERENCES dashboards(id) ON DELETE CASCADE,
  platform TEXT NOT NULL, external_order_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','approved','refused','cancelled','refunded','chargeback')),
  payment_method TEXT, currency TEXT NOT NULL DEFAULT 'BRL',
  gross_cents BIGINT NOT NULL DEFAULT 0, gateway_fee_cents BIGINT NOT NULL DEFAULT 0,
  net_cents BIGINT NOT NULL DEFAULT 0, product_cost_cents BIGINT NOT NULL DEFAULT 0,
  customer_name TEXT, customer_email_hash TEXT, customer_phone_hash TEXT, customer_email_masked TEXT,
  products_json TEXT NOT NULL DEFAULT '[]',
  visitor_id TEXT, traffic_source TEXT,
  campaign_name TEXT, campaign_external_id TEXT,
  adset_name TEXT, adset_external_id TEXT,
  ad_name TEXT, ad_external_id TEXT, placement TEXT,
  attribution_source TEXT NOT NULL DEFAULT 'none',
  unattributed_reason TEXT,
  capi_status TEXT NOT NULL DEFAULT 'not_applicable',
  tracking_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL, approved_at TEXT, refunded_at TEXT, updated_at TEXT NOT NULL,
  UNIQUE (dashboard_id, platform, external_order_id)
);
CREATE INDEX IF NOT EXISTS idx_orders_dash_created ON orders(dashboard_id, created_at);
CREATE INDEX IF NOT EXISTS idx_orders_dash_status ON orders(dashboard_id, status, created_at);
CREATE INDEX IF NOT EXISTS idx_orders_dash_created_status ON orders(dashboard_id, created_at, status);
CREATE INDEX IF NOT EXISTS idx_orders_campaign ON orders(dashboard_id, campaign_external_id, campaign_name);
CREATE TABLE IF NOT EXISTS order_status_history (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  from_status TEXT, to_status TEXT NOT NULL, occurred_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS spend_daily (
  id TEXT PRIMARY KEY,
  dashboard_id TEXT NOT NULL REFERENCES dashboards(id) ON DELETE CASCADE,
  ad_account_id TEXT REFERENCES ad_accounts(id) ON DELETE SET NULL,
  platform TEXT NOT NULL, date TEXT NOT NULL,
  campaign_external_id TEXT, campaign_name TEXT,
  adset_external_id TEXT, adset_name TEXT,
  ad_external_id TEXT, ad_name TEXT,
  spend_cents BIGINT NOT NULL DEFAULT 0, impressions INTEGER NOT NULL DEFAULT 0,
  clicks INTEGER NOT NULL DEFAULT 0, page_views INTEGER NOT NULL DEFAULT 0,
  initiate_checkouts INTEGER NOT NULL DEFAULT 0, leads INTEGER NOT NULL DEFAULT 0,
  source TEXT NOT NULL DEFAULT 'manual', updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_spend_identity ON spend_daily (
  dashboard_id, platform, COALESCE(ad_account_id,''), date,
  COALESCE(campaign_external_id,''), COALESCE(adset_external_id,''), COALESCE(ad_external_id,'')
);
CREATE INDEX IF NOT EXISTS idx_spend_dash_date ON spend_daily(dashboard_id, date);
CREATE INDEX IF NOT EXISTS idx_spend_dash_date_platform ON spend_daily(dashboard_id, date, platform);
CREATE TABLE IF NOT EXISTS usage_counters (
  dashboard_id TEXT NOT NULL, date TEXT NOT NULL, metric TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (dashboard_id, date, metric)
);
CREATE TABLE IF NOT EXISTS audit_log (
  id TEXT PRIMARY KEY, account_id TEXT, user_id TEXT, action TEXT NOT NULL,
  detail_json TEXT, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS integration_settings (
  dashboard_id TEXT PRIMARY KEY REFERENCES dashboards(id) ON DELETE CASCADE,
  origins_json TEXT NOT NULL DEFAULT '[]', pixel_id TEXT, capi_token TEXT,
  capi_enabled INTEGER NOT NULL DEFAULT 0, test_event_code TEXT,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY, dashboard_id TEXT NOT NULL REFERENCES dashboards(id) ON DELETE CASCADE,
  kind TEXT NOT NULL, resource_id TEXT NOT NULL, payload_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0,
  next_at TEXT NOT NULL, lease_until TEXT, last_error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  UNIQUE(dashboard_id,kind,resource_id)
);
CREATE INDEX IF NOT EXISTS idx_jobs_due ON jobs(status,next_at);
CREATE INDEX IF NOT EXISTS idx_jobs_dash_created ON jobs(dashboard_id, created_at DESC);
CREATE TABLE IF NOT EXISTS meta_sync_state (
  ad_account_id TEXT PRIMARY KEY REFERENCES ad_accounts(id) ON DELETE CASCADE,
  last_success_at TEXT, next_at TEXT NOT NULL, failures INTEGER NOT NULL DEFAULT 0,
  last_error TEXT, usage_json TEXT
);
CREATE TABLE IF NOT EXISTS conversion_intents (
  dashboard_id TEXT NOT NULL REFERENCES dashboards(id) ON DELETE CASCADE,
  platform TEXT NOT NULL, external_order_id TEXT NOT NULL, context_json TEXT NOT NULL,
  created_at TEXT NOT NULL, PRIMARY KEY(dashboard_id,platform,external_order_id)
);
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
