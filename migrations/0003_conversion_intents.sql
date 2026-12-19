CREATE TABLE IF NOT EXISTS conversion_intents (
 dashboard_id TEXT NOT NULL REFERENCES dashboards(id) ON DELETE CASCADE,
 platform TEXT NOT NULL, external_order_id TEXT NOT NULL, context_json TEXT NOT NULL,
 created_at TEXT NOT NULL, PRIMARY KEY(dashboard_id,platform,external_order_id)
);
