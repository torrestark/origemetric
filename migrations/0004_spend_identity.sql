CREATE TABLE IF NOT EXISTS spend_daily_v2 (
  id TEXT PRIMARY KEY,
  dashboard_id TEXT NOT NULL REFERENCES dashboards(id) ON DELETE CASCADE,
  ad_account_id TEXT REFERENCES ad_accounts(id) ON DELETE SET NULL,
  platform TEXT NOT NULL, date TEXT NOT NULL,
  campaign_external_id TEXT, campaign_name TEXT,
  adset_external_id TEXT, adset_name TEXT,
  ad_external_id TEXT, ad_name TEXT,
  spend_cents INTEGER NOT NULL DEFAULT 0, impressions INTEGER NOT NULL DEFAULT 0,
  clicks INTEGER NOT NULL DEFAULT 0, page_views INTEGER NOT NULL DEFAULT 0,
  initiate_checkouts INTEGER NOT NULL DEFAULT 0, leads INTEGER NOT NULL DEFAULT 0,
  source TEXT NOT NULL DEFAULT 'manual', updated_at TEXT NOT NULL
);
INSERT INTO spend_daily_v2 (id,dashboard_id,ad_account_id,platform,date,campaign_external_id,campaign_name,adset_external_id,adset_name,ad_external_id,ad_name,spend_cents,impressions,clicks,page_views,initiate_checkouts,leads,source,updated_at) SELECT id,dashboard_id,ad_account_id,platform,date,campaign_external_id,campaign_name,adset_external_id,adset_name,ad_external_id,ad_name,spend_cents,impressions,clicks,page_views,initiate_checkouts,leads,source,updated_at FROM (SELECT *, ROW_NUMBER() OVER (PARTITION BY dashboard_id,platform,COALESCE(ad_account_id,''),date,COALESCE(campaign_external_id,''),COALESCE(adset_external_id,''),COALESCE(ad_external_id,'') ORDER BY updated_at DESC,id DESC) AS rn FROM spend_daily) WHERE rn=1;
DROP TABLE spend_daily;
ALTER TABLE spend_daily_v2 RENAME TO spend_daily;
CREATE UNIQUE INDEX idx_spend_identity ON spend_daily (dashboard_id,platform,COALESCE(ad_account_id,''),date,COALESCE(campaign_external_id,''),COALESCE(adset_external_id,''),COALESCE(ad_external_id,''));
CREATE INDEX idx_spend_dash_date ON spend_daily(dashboard_id,date);
