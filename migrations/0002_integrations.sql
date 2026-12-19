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
CREATE TABLE IF NOT EXISTS meta_sync_state (
 ad_account_id TEXT PRIMARY KEY REFERENCES ad_accounts(id) ON DELETE CASCADE,
 last_success_at TEXT, next_at TEXT NOT NULL, failures INTEGER NOT NULL DEFAULT 0,
 last_error TEXT, usage_json TEXT
);
