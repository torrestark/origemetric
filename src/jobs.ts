import { Repository, nowIso } from "./db/repository.ts";
import { decryptSecret, randomId } from "./core/crypto.ts";
import { MetaClient, MetaApiError } from "./meta/client.ts";
import type { AppEnv } from "./app.ts";

async function enqueue(repo: Repository, dashboard: string, kind: string, resource: string, payload: unknown) {
  await repo.db.run(
    `INSERT INTO jobs (id,dashboard_id,kind,resource_id,payload_json,next_at,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(dashboard_id,kind,resource_id) DO NOTHING`,
    [randomId(), dashboard, kind, resource, JSON.stringify(payload), nowIso(), nowIso(), nowIso()]);
}

export async function saveConversionIntent(repo: Repository, dashboard: string, order: any, raw: any) {
  const c = order?.conversion ?? raw?.conversion ?? raw?.data?.conversion;
  if (c?.consent === false) {
    await repo.db.run(`INSERT INTO conversion_intents (dashboard_id,platform,external_order_id,context_json,created_at) VALUES (?,?,?,'{"consent":false}',?) ON CONFLICT(dashboard_id,platform,external_order_id) DO UPDATE SET context_json=excluded.context_json`,[dashboard,order.platform,order.orderId,nowIso()]);
    return;
  }
  if (c?.consent !== true) return;
  // Armazena apenas campos explícitos de conversão, nunca o payload bruto nem PII em claro.
  const context = {
    consent: true,
    event_source_url: String(c.event_source_url ?? "").slice(0, 2048),
    user_agent: String(c.user_agent ?? "").slice(0, 1024),
    fbp: (c.fbp ?? order?.tracking?.fbp) ? String(c.fbp ?? order.tracking.fbp).slice(0, 256) : null,
    fbc: (c.fbc ?? order?.tracking?.fbc) ? String(c.fbc ?? order.tracking.fbc).slice(0, 256) : null,
  };
  try {
    const u = new URL(context.event_source_url);
    u.search = "";
    u.hash = "";
    context.event_source_url = u.toString();
  } catch {
    return;
  }
  await repo.db.run(
    `INSERT INTO conversion_intents (dashboard_id,platform,external_order_id,context_json,created_at)
     VALUES (?,?,?,?,?)
     ON CONFLICT(dashboard_id,platform,external_order_id) DO UPDATE SET context_json=excluded.context_json`,
    [dashboard, order.platform, order.orderId, JSON.stringify(context), nowIso()]);
}

export async function recoverPurchases(repo: Repository) {
  const orders = await repo.db.all(
    `SELECT o.id, o.dashboard_id FROM orders o
     JOIN conversion_intents c ON c.dashboard_id = o.dashboard_id AND c.platform = o.platform AND c.external_order_id = o.external_order_id
     WHERE o.status = 'approved'
       AND NOT EXISTS (
         SELECT 1 FROM jobs j WHERE j.dashboard_id = o.dashboard_id AND j.kind = 'purchase' AND j.resource_id = o.id
       )
     LIMIT 100`);
  for (const order of orders) await ensurePurchaseJob(repo, order.dashboard_id, order.id);
}

export async function ensurePurchaseJob(repo: Repository, dashboard: string, orderId: string) {
  const order = await repo.db.get("SELECT * FROM orders WHERE id=? AND dashboard_id=?", [orderId, dashboard]);
  if (!order) return;
  if (order.status !== "approved") {
    if (order.status === "refunded" || order.status === "chargeback" || order.status === "cancelled") {
      await repo.db.run(
        "UPDATE jobs SET status='cancelled', updated_at=? WHERE dashboard_id=? AND kind='purchase' AND resource_id=? AND status IN ('pending','dead')",
        [nowIso(), dashboard, orderId]);
      await repo.db.run("UPDATE orders SET capi_status='cancelled' WHERE id=? AND capi_status IN ('queued','not_applicable')", [orderId]);
    }
    return;
  }

  const settings = await repo.db.get("SELECT * FROM integration_settings WHERE dashboard_id=?", [dashboard]);
  if (!settings?.capi_enabled) {
    await repo.db.run("UPDATE orders SET capi_status='disabled' WHERE id=? AND capi_status='not_applicable'", [orderId]);
    return;
  }

  const intent = await repo.db.get(
    "SELECT context_json FROM conversion_intents WHERE dashboard_id=? AND platform=? AND external_order_id=?",
    [dashboard, order.platform, order.external_order_id]);
  const context = intent ? JSON.parse(intent.context_json) : null;
  if (context?.consent !== true) {
    await repo.db.run("UPDATE orders SET capi_status='skipped_no_consent' WHERE id=?", [orderId]);
    return;
  }

  let source: URL;
  try { source = new URL(context.event_source_url); } catch {
    await repo.db.run("UPDATE orders SET capi_status='skipped_missing_context' WHERE id=?", [orderId]);
    return;
  }
  if (!["https:", "http:"].includes(source.protocol) || !context.user_agent) {
    await repo.db.run("UPDATE orders SET capi_status='skipped_missing_context' WHERE id=?", [orderId]);
    return;
  }
  const allowedOrigins: string[] = JSON.parse(settings.origins_json || "[]");
  if (!allowedOrigins.includes(source.origin)) {
    await repo.db.run("UPDATE orders SET capi_status='skipped_origin_not_allowed' WHERE id=?", [orderId]);
    return;
  }

  source.search = "";
  source.hash = "";
  await enqueue(repo, dashboard, "purchase", orderId, {
    eventName: "Purchase",
    eventId: `purchase:${orderId}`,
    eventTime: Math.floor(Date.parse(order.approved_at ?? order.created_at) / 1000),
    valueCents: order.gross_cents,
    currency: order.currency,
    emailHash: order.customer_email_hash,
    phoneHash: order.customer_phone_hash,
    eventSourceUrl: source.toString(),
    userAgent: String(context.user_agent).slice(0, 1024),
    fbp: context.fbp ? String(context.fbp).slice(0, 256) : null,
    fbc: context.fbc ? String(context.fbc).slice(0, 256) : null,
    pixelId: settings.pixel_id,
    testEventCode: settings.test_event_code,
  });
  await repo.db.run(
    "UPDATE orders SET capi_status = COALESCE((SELECT CASE WHEN status IN ('pending','processing') THEN 'queued' ELSE status END FROM jobs WHERE dashboard_id=? AND kind='purchase' AND resource_id=?),'queued') WHERE id = ?",
    [dashboard,orderId,orderId]);
}

export async function scheduleSync(repo: Repository, account: any) {
  const resource = `${account.id}:${nowIso().slice(0, 16)}`;
  await enqueue(repo, account.dashboard_id, "sync", resource, { accountId: account.id });
}

export async function scheduleDueSyncs(repo: Repository) {
  const accounts = await repo.db.all(
    `SELECT a.* FROM ad_accounts a LEFT JOIN meta_sync_state s ON s.ad_account_id=a.id
     WHERE a.platform='meta' AND a.status='connected' AND a.access_token_encrypted IS NOT NULL
       AND (s.next_at IS NULL OR s.next_at<=?)
     ORDER BY COALESCE(s.next_at,'') LIMIT 20`,
    [nowIso()]);
  const pending = await repo.db.all("SELECT payload_json FROM jobs WHERE kind='sync' AND status IN ('pending','processing')");
  const ids = new Set(pending.map((j) => JSON.parse(j.payload_json).accountId));
  for (const account of accounts) {
    if (!ids.has(account.id)) await scheduleSync(repo, account);
  }
}

export async function processJobs(repo: Repository, env: AppEnv, limit = 10) {
  const jobs = await repo.db.all(
    `SELECT * FROM jobs WHERE (status='pending' AND next_at<=?) OR (status='processing' AND lease_until<=?)
     ORDER BY next_at LIMIT ?`,
    [nowIso(), nowIso(), limit]);

  for (const job of jobs) {
    const lease = new Date(Date.now() + 120_000).toISOString();
    const claimed = await repo.db.run(
      `UPDATE jobs SET status='processing',lease_until=?,attempts=attempts+1,updated_at=?
       WHERE id=? AND ((status='pending' AND next_at<=?) OR (status='processing' AND lease_until<=?))`,
      [lease, nowIso(), job.id, nowIso(), nowIso()]);
    if (!claimed.changes) continue;

    const payload = JSON.parse(job.payload_json || "{}");
    let usage: unknown = null;
    try {
      if (env.EXTERNAL_INTEGRATIONS_DISABLED === "true") throw new Error("external_integrations_disabled");
      if (!env.APP_SECRET) throw new Error("credentials_unavailable");
      if (job.kind === "purchase") {
        const settings = await repo.db.get("SELECT * FROM integration_settings WHERE dashboard_id=?", [job.dashboard_id]);
        const order = await repo.db.get("SELECT status,platform,external_order_id FROM orders WHERE id=? AND dashboard_id=?", [job.resource_id, job.dashboard_id]);
        const consent = order ? await repo.db.get("SELECT context_json FROM conversion_intents WHERE dashboard_id=? AND platform=? AND external_order_id=?",[job.dashboard_id,order.platform,order.external_order_id]) : null;
        if (!settings?.capi_enabled || order?.status !== "approved" || !consent || JSON.parse(consent.context_json).consent !== true) {
          await repo.db.run("UPDATE jobs SET status='cancelled',lease_until=NULL,updated_at=? WHERE id=?", [nowIso(), job.id]);
          await repo.db.run("UPDATE orders SET capi_status='cancelled' WHERE id=? AND dashboard_id=?", [job.resource_id, job.dashboard_id]);
          continue;
        }
        if (settings.pixel_id !== payload.pixelId || settings.test_event_code !== payload.testEventCode) {
          throw new Error("configuration_changed");
        }
        if (Date.now() / 1000 - payload.eventTime > 7 * 86400) throw new Error("event_expired");
        const client = new MetaClient({
          accessToken: await decryptSecret(settings.capi_token, env.APP_SECRET),
          apiVersion: env.META_API_VERSION,
          fetchImpl: env.META_FETCH,
        });
        const result = await client.sendCapiEvent(payload.pixelId, payload);
        if (result.events_received !== 1) throw new Error("delivery_unconfirmed");
        await repo.db.run("UPDATE orders SET capi_status='sent' WHERE id=? AND dashboard_id=?", [job.resource_id, job.dashboard_id]);
      } else if (job.kind === "sync") {
        const account = await repo.adAccountById(job.dashboard_id, payload.accountId);
        if (!account?.access_token_encrypted) throw new Error("credentials_unavailable");
        const client = new MetaClient({
          accessToken: await decryptSecret(account.access_token_encrypted, env.APP_SECRET),
          apiVersion: env.META_API_VERSION,
          fetchImpl: env.META_FETCH,
        });
        const until = nowIso().slice(0, 10);
        const since = new Date(Date.now() - 27 * 86400_000).toISOString().slice(0, 10);
        const rows = await client.adInsights(account.external_id, since, until);
        for (const row of rows) {
          await repo.upsertSpend(job.dashboard_id, { ...MetaClient.insightToSpend(row), adAccountId: account.id });
        }
        usage = client.usage;
        await repo.db.run(
          `INSERT INTO meta_sync_state (ad_account_id,last_success_at,next_at,failures,usage_json)
           VALUES (?,?,?,0,?)
           ON CONFLICT(ad_account_id) DO UPDATE SET
             last_success_at=excluded.last_success_at,
             next_at=excluded.next_at,
             failures=0,
             last_error=NULL,
             usage_json=excluded.usage_json`,
          [account.id, nowIso(), new Date(Date.now() + 1_800_000).toISOString(), JSON.stringify(usage)]);
      } else {
        throw new Error("unknown_job");
      }

      await repo.db.run("UPDATE jobs SET status='sent',last_error=NULL,lease_until=NULL,updated_at=? WHERE id=?", [nowIso(), job.id]);
      await repo.audit(null, null, `job.${job.kind}.sent`, { id: job.id, dashboardId: job.dashboard_id });
    } catch (error) {
      const e = error as any;
      const attempts = job.attempts + 1;
      const transient = !(e instanceof MetaApiError) || e.status >= 500 || e.status === 429 || [17, 32, 613, 80004].includes(e.code ?? 0);
      const dead = attempts >= 5 || !transient || ["event_expired", "configuration_changed", "unknown_job", "external_integrations_disabled"].includes(e.message);
      const next = new Date(Date.now() + Math.min(86_400_000, 60_000 * 2 ** attempts * (0.8 + Math.random() * 0.4))).toISOString();
      const code = e instanceof MetaApiError
        ? `meta_http_${e.status}_code_${e.code}`
        : (["event_expired", "configuration_changed", "credentials_unavailable", "delivery_unconfirmed"].includes(e?.message)
            ? String(e.message)
            : "processing_failed");
      await repo.db.run(
        "UPDATE jobs SET status=?,next_at=?,lease_until=NULL,last_error=?,updated_at=? WHERE id=?",
        [dead ? "dead" : "pending", next, code, nowIso(), job.id]);
      if (job.kind === "purchase" && dead) {
        await repo.db.run("UPDATE orders SET capi_status='dead' WHERE id=? AND dashboard_id=?", [job.resource_id, job.dashboard_id]);
      }
      if (job.kind === "sync" && !transient) {
        await repo.db.run("UPDATE ad_accounts SET status='error' WHERE id=? AND dashboard_id=?", [payload.accountId, job.dashboard_id]);
      }
      if (job.kind === "sync") {
        await repo.db.run(
          `INSERT INTO meta_sync_state (ad_account_id,next_at,failures,last_error) VALUES (?,?,1,?)
           ON CONFLICT(ad_account_id) DO UPDATE SET
             next_at=excluded.next_at,
             failures=meta_sync_state.failures+1,
             last_error=excluded.last_error`,
          [payload.accountId, next, code]);
      }
    }
  }
  return jobs.length;
}
