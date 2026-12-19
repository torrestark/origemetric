import type { SqlExecutor } from "./executor.ts";
import { randomId, randomToken, sha256Hex } from "../core/crypto.ts";
import { attributionFromTracking, hasAnyUtm } from "../core/utm.ts";
import { canTransition } from "../core/orders.ts";
import { div, type OrderAggregate, type SpendAggregate } from "../core/metrics.ts";
import type { AttributionModel, NormalizedOrder, TrackingParameters } from "../core/types.ts";

export const nowIso = () => new Date().toISOString();
export const todayUtc = () => new Date().toISOString().slice(0, 10);

export interface ReportFilters {
  from: string;
  to: string;
  fromIso: string;
  toIso: string;
  platform?: string | null;
  campaign?: string | null;
  ad?: string | null;
  status?: string | null;
  search?: string | null;
  model?: AttributionModel;
}

export class Repository {
  db: SqlExecutor;
  constructor(db: SqlExecutor) { this.db = db; }

  // ---------- contas / usuários / sessões / recuperação de senha ----------
  async createAccountWithOwner(name: string, email: string, passwordHash: string, userName: string | null) {
    const accountId = randomId(); const userId = randomId(); const now = nowIso();
    await this.db.run("INSERT INTO accounts (id, name, created_at) VALUES (?, ?, ?)", [accountId, name, now]);
    await this.db.run(
      "INSERT INTO users (id, email, password_hash, name, created_at) VALUES (?, ?, ?, ?, ?)",
      [userId, email, passwordHash, userName, now]);
    await this.db.run(
      "INSERT INTO account_members (account_id, user_id, role, created_at) VALUES (?, ?, 'owner', ?)",
      [accountId, userId, now]);
    return { accountId, userId };
  }
  async userByEmail(email: string) {
    return this.db.get("SELECT * FROM users WHERE lower(email) = lower(?)", [email]);
  }
  async userById(userId: string) {
    return this.db.get("SELECT * FROM users WHERE id = ?", [userId]);
  }
  async createSession(userId: string): Promise<string> {
    const token = randomToken(32);
    const expires = new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString();
    await this.db.run(
      "INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?)",
      [randomId(), userId, await sha256Hex(token), expires, nowIso()]);
    return token;
  }
  async userBySessionToken(token: string) {
    return this.db.get(
      `SELECT u.id, u.email, u.name FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ? AND s.expires_at > ?`,
      [await sha256Hex(token), nowIso()]);
  }
  async deleteSession(token: string) {
    await this.db.run("DELETE FROM sessions WHERE token_hash = ?", [await sha256Hex(token)]);
  }
  async revokeAllUserSessions(userId: string, keepToken?: string | null) {
    if (keepToken) {
      await this.db.run("DELETE FROM sessions WHERE user_id = ? AND token_hash <> ?", [userId, await sha256Hex(keepToken)]);
    } else {
      await this.db.run("DELETE FROM sessions WHERE user_id = ?", [userId]);
    }
  }
  async updateUserPassword(userId: string, passwordHash: string, keepToken?: string | null) {
    await this.db.run("UPDATE users SET password_hash = ? WHERE id = ?", [passwordHash, userId]);
    await this.revokeAllUserSessions(userId, keepToken);
  }
  async createPasswordReset(userId: string, ttlMinutes = 30): Promise<string> {
    const raw = "rst_" + randomToken(24);
    const now = nowIso();
    const expires = new Date(Date.now() + ttlMinutes * 60_000).toISOString();
    await this.db.run("UPDATE password_resets SET used_at = ? WHERE user_id = ? AND used_at IS NULL", [now, userId]);
    await this.db.run(
      "INSERT INTO password_resets (id, user_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?)",
      [randomId(), userId, await sha256Hex(raw), expires, now]);
    return raw;
  }
  async consumePasswordReset(rawToken: string, newPasswordHash: string): Promise<string | null> {
    const hash = await sha256Hex(rawToken);
    const now = nowIso();
    const row = await this.db.get<{ id: string; user_id: string }>(
      "SELECT id, user_id FROM password_resets WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?",
      [hash, now]);
    if (!row) return null;
    const claimed = await this.db.run(
      "UPDATE password_resets SET used_at = ? WHERE id = ? AND used_at IS NULL",
      [now, row.id]);
    if (!claimed.changes) return null;
    await this.updateUserPassword(row.user_id, newPasswordHash, null);
    return row.user_id;
  }
  async deleteUserAndOwnedSingleAccounts(userId: string) {
    const owned = await this.db.all<{ account_id: string }>(
      "SELECT account_id FROM account_members WHERE user_id = ? AND role = 'owner'", [userId]);
    for (const row of owned) {
      const others = await this.db.get<{ cnt: number }>(
        "SELECT COUNT(*) AS cnt FROM account_members WHERE account_id = ? AND user_id <> ?",
        [row.account_id, userId]);
      if (!Number(others?.cnt ?? 0)) {
        await this.db.run("DELETE FROM accounts WHERE id = ?", [row.account_id]);
      }
    }
    await this.db.run("DELETE FROM users WHERE id = ?", [userId]);
  }

  // ---------- membros e permissões ----------
  async accountsForUser(userId: string) {
    return this.db.all(
      `SELECT a.id, a.name, m.role FROM accounts a
       JOIN account_members m ON m.account_id = a.id WHERE m.user_id = ? ORDER BY a.created_at`,
      [userId]);
  }
  async roleInAccount(userId: string, accountId: string): Promise<string | null> {
    const row = await this.db.get(
      "SELECT role FROM account_members WHERE user_id = ? AND account_id = ?", [userId, accountId]);
    return row?.role ?? null;
  }
  async listAccountMembers(accountId: string) {
    return this.db.all(
      `SELECT u.id AS user_id, u.email, u.name, m.role, m.created_at
       FROM account_members m JOIN users u ON u.id = m.user_id
       WHERE m.account_id = ? ORDER BY m.created_at`, [accountId]);
  }
  async addMemberByEmail(accountId: string, email: string, role: string): Promise<boolean> {
    const user = await this.userByEmail(email);
    if (!user) return false;
    await this.db.run(
      `INSERT INTO account_members (account_id, user_id, role, created_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(account_id, user_id) DO UPDATE SET role = excluded.role WHERE account_members.role <> 'owner'`,
      [accountId, user.id, role, nowIso()]);
    return true;
  }
  async removeAccountMember(accountId: string, targetUserId: string): Promise<boolean> {
    const res = await this.db.run(
      "DELETE FROM account_members WHERE account_id = ? AND user_id = ? AND role <> 'owner'",
      [accountId, targetUserId]);
    return res.changes > 0;
  }

  // ---------- dashboards / projetos / tokens / contas de anúncio ----------
  async createDashboard(accountId: string, name: string, currency = "BRL", timezone = "America/Sao_Paulo") {
    const id = randomId();
    const publicKey = "pk_" + randomToken(16);
    await this.db.run(
      `INSERT INTO dashboards (id, account_id, name, currency, timezone, attribution_window_days, public_key, created_at)
       VALUES (?, ?, ?, ?, ?, 30, ?, ?)`,
      [id, accountId, name, currency, timezone, publicKey, nowIso()]);
    return this.dashboardById(id);
  }
  async updateDashboardSettings(dashboardId: string, settings: {
    name?: string | null;
    currency?: string | null;
    timezone?: string | null;
    attributionWindowDays?: number | null;
    taxRateBps?: number | null;
    customCostCents?: number | null;
    retentionDays?: number | null;
  }) {
    await this.db.run(
      `UPDATE dashboards SET
         name = COALESCE(?, name),
         currency = COALESCE(?, currency),
         timezone = COALESCE(?, timezone),
         attribution_window_days = COALESCE(?, attribution_window_days),
         tax_rate_bps = COALESCE(?, tax_rate_bps),
         custom_cost_cents = COALESCE(?, custom_cost_cents),
         retention_days = COALESCE(?, retention_days)
       WHERE id = ?`,
      [
        settings.name ?? null,
        settings.currency ?? null,
        settings.timezone ?? null,
        settings.attributionWindowDays ?? null,
        settings.taxRateBps ?? null,
        settings.customCostCents ?? null,
        settings.retentionDays ?? null,
        dashboardId,
      ]);
    return this.dashboardById(dashboardId);
  }
  async dashboardById(id: string) { return this.db.get("SELECT * FROM dashboards WHERE id = ?", [id]); }
  async dashboardByPublicKey(key: string) {
    return this.db.get("SELECT * FROM dashboards WHERE public_key = ?", [key]);
  }
  async dashboardsForUser(userId: string) {
    return this.db.all(
      `SELECT d.*, m.role AS member_role FROM dashboards d JOIN account_members m ON m.account_id = d.account_id
       WHERE m.user_id = ? ORDER BY d.created_at`, [userId]);
  }
  /** Retorna o dashboard somente se o usuário for membro da conta dona (isolamento). */
  async dashboardForUser(userId: string, dashboardId: string) {
    return this.db.get(
      `SELECT d.*, m.role AS member_role FROM dashboards d
       JOIN account_members m ON m.account_id = d.account_id
       WHERE d.id = ? AND m.user_id = ?`, [dashboardId, userId]);
  }
  async createApiToken(dashboardId: string, name: string, scopes = "orders:write"): Promise<string> {
    const token = "tk_" + randomToken(24);
    await this.db.run(
      `INSERT INTO api_tokens (id, dashboard_id, name, token_hash, scopes, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [randomId(), dashboardId, name, await sha256Hex(token), scopes, nowIso()]);
    return token;
  }
  async revokeApiToken(dashboardId: string, tokenId: string): Promise<boolean> {
    const res = await this.db.run(
      "UPDATE api_tokens SET revoked_at = ? WHERE id = ? AND dashboard_id = ? AND revoked_at IS NULL",
      [nowIso(), tokenId, dashboardId]);
    return res.changes > 0;
  }
  async dashboardByApiToken(token: string) {
    const hash = await sha256Hex(token);
    const row = await this.db.get(
      `SELECT d.* FROM api_tokens t JOIN dashboards d ON d.id = t.dashboard_id
       WHERE t.token_hash = ? AND t.revoked_at IS NULL`, [hash]);
    if (row) {
      await this.db.run("UPDATE api_tokens SET last_used_at = ? WHERE token_hash = ?", [nowIso(), hash]);
    }
    return row;
  }
  async listApiTokens(dashboardId: string) {
    return this.db.all(
      "SELECT id, name, scopes, last_used_at, revoked_at, created_at FROM api_tokens WHERE dashboard_id = ? ORDER BY created_at DESC",
      [dashboardId]);
  }

  // ---------- webhooks multi-gateway ----------
  async listWebhookEndpoints(dashboardId: string) {
    return this.db.all(
      `SELECT id, gateway, name, active, last_received_at, last_error, received_count, error_count, created_at, updated_at,
       CASE WHEN secret_encrypted IS NULL THEN 0 ELSE 1 END AS has_secret
       FROM webhook_endpoints WHERE dashboard_id = ? ORDER BY gateway`,
      [dashboardId]);
  }
  async webhookEndpointByGateway(dashboardId: string, gateway: string) {
    return this.db.get(
      "SELECT * FROM webhook_endpoints WHERE dashboard_id = ? AND gateway = ?",
      [dashboardId, gateway.toLowerCase()]);
  }
  async upsertWebhookEndpoint(
    dashboardId: string,
    gateway: string,
    name: string,
    secretEncrypted: string | null,
    active = true,
    clearSecret = false,
  ) {
    const gw = gateway.toLowerCase();
    const existing = await this.webhookEndpointByGateway(dashboardId, gw);
    const now = nowIso();
    if (existing) {
      const nextSecret = clearSecret ? null : (secretEncrypted ?? existing.secret_encrypted);
      await this.db.run(
        `UPDATE webhook_endpoints SET name = ?, secret_encrypted = ?, active = ?, updated_at = ?
         WHERE id = ? AND dashboard_id = ?`,
        [name, nextSecret, active ? 1 : 0, now, existing.id, dashboardId]);
      return this.webhookEndpointByGateway(dashboardId, gw);
    }
    await this.db.run(
      `INSERT INTO webhook_endpoints (id, dashboard_id, gateway, name, secret_encrypted, active, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [randomId(), dashboardId, gw, name, secretEncrypted, active ? 1 : 0, now, now]);
    return this.webhookEndpointByGateway(dashboardId, gw);
  }
  async recordWebhookLog(
    dashboardId: string,
    gateway: string,
    statusCode: number,
    action: string,
    externalOrderId: string | null,
    errorCode: string | null,
  ) {
    const now = nowIso();
    const gw = gateway.toLowerCase();
    await this.db.run(
      `INSERT INTO webhook_logs (id, dashboard_id, gateway, status_code, action, external_order_id, error_code, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [randomId(), dashboardId, gw, statusCode, action, externalOrderId, errorCode, now]);
    const isErr = statusCode >= 400 ? 1 : 0;
    await this.db.run(
      `UPDATE webhook_endpoints SET
         last_received_at = ?,
         last_error = CASE WHEN ? = 1 THEN ? ELSE last_error END,
         received_count = received_count + 1,
         error_count = error_count + ?,
         updated_at = ?
       WHERE dashboard_id = ? AND gateway = ?`,
      [now, isErr, errorCode, isErr, now, dashboardId, gw]);
  }
  async listWebhookLogs(dashboardId: string, limit = 40) {
    return this.db.all(
      `SELECT id, gateway, status_code, action, external_order_id, error_code, created_at
       FROM webhook_logs WHERE dashboard_id = ? ORDER BY created_at DESC LIMIT ?`,
      [dashboardId, limit]);
  }

  // ---------- Meta OAuth & Contas de Anúncio ----------
  async createMetaOAuthState(dashboardId: string, userId: string, redirectUri: string): Promise<string> {
    const rawState = randomToken(24);
    const expires = new Date(Date.now() + 10 * 60_000).toISOString();
    await this.db.run(
      `INSERT INTO meta_oauth_states (state_hash, dashboard_id, user_id, redirect_uri, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [await sha256Hex(rawState), dashboardId, userId, redirectUri, expires, nowIso()]);
    return rawState;
  }
  async consumeMetaOAuthState(rawState: string, userId: string) {
    const hash = await sha256Hex(rawState);
    const now = nowIso();
    const row = await this.db.get<{
      state_hash: string; dashboard_id: string; user_id: string; redirect_uri: string;
    }>(
      "SELECT state_hash, dashboard_id, user_id, redirect_uri FROM meta_oauth_states WHERE state_hash = ? AND used_at IS NULL AND expires_at > ? AND user_id = ?",
      [hash, now, userId]);
    if (!row) return null;
    const claimed = await this.db.run(
      "UPDATE meta_oauth_states SET used_at = ? WHERE state_hash = ? AND used_at IS NULL",
      [now, hash]);
    return claimed.changes ? row : null;
  }
  async saveMetaConnection(
    dashboardId: string,
    conn: {
      metaUserId: string | null;
      metaUserName: string | null;
      authMode: "oauth" | "system_token";
      accessTokenEncrypted: string;
      tokenExpiresAt: string | null;
      scopes: string | null;
      discoveredAccounts: unknown[];
    },
  ) {
    const now = nowIso();
    await this.db.run(
      `INSERT INTO meta_connections (
         id, dashboard_id, meta_user_id, meta_user_name, auth_mode,
         access_token_encrypted, token_expires_at, scopes, discovered_accounts_json, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(dashboard_id) DO UPDATE SET
         meta_user_id = excluded.meta_user_id,
         meta_user_name = excluded.meta_user_name,
         auth_mode = excluded.auth_mode,
         access_token_encrypted = excluded.access_token_encrypted,
         token_expires_at = excluded.token_expires_at,
         scopes = excluded.scopes,
         discovered_accounts_json = excluded.discovered_accounts_json,
         updated_at = excluded.updated_at`,
      [
        randomId(), dashboardId, conn.metaUserId, conn.metaUserName, conn.authMode,
        conn.accessTokenEncrypted, conn.tokenExpiresAt, conn.scopes,
        JSON.stringify(conn.discoveredAccounts ?? []), now, now,
      ]);
  }
  async getMetaConnection(dashboardId: string) {
    return this.db.get("SELECT * FROM meta_connections WHERE dashboard_id = ?", [dashboardId]);
  }
  async deleteMetaConnection(dashboardId: string) {
    await this.db.run("DELETE FROM meta_connections WHERE dashboard_id = ?", [dashboardId]);
  }

  async upsertAdAccount(dashboardId: string, platform: string, externalId: string, name: string | null,
    currency: string | null, accessTokenEncrypted: string | null) {
    const existing = await this.db.get(
      "SELECT * FROM ad_accounts WHERE dashboard_id = ? AND platform = ? AND external_id = ?",
      [dashboardId, platform, externalId]);
    if (existing) {
      await this.db.run(
        `UPDATE ad_accounts SET name = COALESCE(?, name), currency = COALESCE(?, currency),
         access_token_encrypted = COALESCE(?, access_token_encrypted), status = 'connected' WHERE id = ?`,
        [name, currency, accessTokenEncrypted, existing.id]);
      return this.db.get("SELECT * FROM ad_accounts WHERE id = ?", [existing.id]);
    }
    const id = randomId();
    await this.db.run(
      `INSERT INTO ad_accounts (id, dashboard_id, platform, external_id, name, currency, access_token_encrypted, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'connected', ?)`,
      [id, dashboardId, platform, externalId, name, currency, accessTokenEncrypted, nowIso()]);
    return this.db.get("SELECT * FROM ad_accounts WHERE id = ?", [id]);
  }
  async listAdAccounts(dashboardId: string) {
    return this.db.all(
      `SELECT id, platform, external_id, name, currency, status, created_at,
       CASE WHEN access_token_encrypted IS NULL THEN 0 ELSE 1 END AS has_token
       FROM ad_accounts WHERE dashboard_id = ? ORDER BY created_at`, [dashboardId]);
  }
  async adAccountById(dashboardId: string, id: string) {
    return this.db.get("SELECT * FROM ad_accounts WHERE dashboard_id = ? AND id = ?", [dashboardId, id]);
  }
  async deleteAdAccount(dashboardId: string, id: string): Promise<boolean> {
    const res = await this.db.run("DELETE FROM ad_accounts WHERE dashboard_id = ? AND id = ?", [dashboardId, id]);
    return res.changes > 0;
  }

  // ---------- visitantes, identidade determinística, toques e eventos ----------
  async recordIdentity(
    dashboardId: string,
    visitorId: string,
    emailHash: string | null | undefined,
    phoneHash: string | null | undefined,
  ) {
    const now = nowIso();
    if (emailHash) {
      await this.db.run(
        `INSERT INTO visitor_identities (dashboard_id, identity_hash, identity_type, visitor_id, updated_at)
         VALUES (?, ?, 'email', ?, ?)
         ON CONFLICT(dashboard_id, identity_type, identity_hash)
         DO UPDATE SET visitor_id = excluded.visitor_id, updated_at = excluded.updated_at`,
        [dashboardId, emailHash, visitorId, now]);
    }
    if (phoneHash) {
      await this.db.run(
        `INSERT INTO visitor_identities (dashboard_id, identity_hash, identity_type, visitor_id, updated_at)
         VALUES (?, ?, 'phone', ?, ?)
         ON CONFLICT(dashboard_id, identity_type, identity_hash)
         DO UPDATE SET visitor_id = excluded.visitor_id, updated_at = excluded.updated_at`,
        [dashboardId, phoneHash, visitorId, now]);
    }
  }
  async findVisitorByIdentity(
    dashboardId: string,
    emailHash: string | null | undefined,
    phoneHash: string | null | undefined,
  ): Promise<string | null> {
    if (emailHash) {
      const r = await this.db.get<{ visitor_id: string }>(
        "SELECT visitor_id FROM visitor_identities WHERE dashboard_id = ? AND identity_type = 'email' AND identity_hash = ?",
        [dashboardId, emailHash]);
      if (r?.visitor_id) return r.visitor_id;
    }
    if (phoneHash) {
      const r = await this.db.get<{ visitor_id: string }>(
        "SELECT visitor_id FROM visitor_identities WHERE dashboard_id = ? AND identity_type = 'phone' AND identity_hash = ?",
        [dashboardId, phoneHash]);
      if (r?.visitor_id) return r.visitor_id;
    }
    return null;
  }

  async recordTouch(dashboardId: string, visitorId: string, t: TrackingParameters,
    landingUrl: string | null, referrer: string | null, occurredAt = nowIso()) {
    await this.db.run(
      `INSERT INTO visitors (id, dashboard_id, visitor_id, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(dashboard_id, visitor_id) DO UPDATE SET last_seen_at = excluded.last_seen_at`,
      [randomId(), dashboardId, visitorId, occurredAt, occurredAt]);
    if (!hasAnyUtm(t)) return;
    await this.db.run(
      `INSERT INTO touches (
         id, dashboard_id, visitor_id, occurred_at, utm_source, utm_campaign,
         utm_medium, utm_content, utm_term, src, sck, xcod, landing_url, referrer,
         fbclid, gclid, ttclid, click_id, fbp, fbc
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        randomId(), dashboardId, visitorId, occurredAt, t.utm_source ?? null, t.utm_campaign ?? null,
        t.utm_medium ?? null, t.utm_content ?? null, t.utm_term ?? null, t.src ?? null,
        t.sck ?? null, t.xcod ?? null, landingUrl, referrer,
        t.fbclid ?? null, t.gclid ?? null, t.ttclid ?? null, t.clickId ?? null, t.fbp ?? null, t.fbc ?? null,
      ]);
  }
  async lastTouch(dashboardId: string, visitorId: string, windowDays: number, beforeIso: string) {
    const since = new Date(new Date(beforeIso).getTime() - windowDays * 24 * 3600 * 1000).toISOString();
    return this.db.get(
      `SELECT * FROM touches WHERE dashboard_id = ? AND visitor_id = ?
       AND occurred_at <= ? AND occurred_at >= ?
       AND (utm_campaign IS NOT NULL OR utm_source IS NOT NULL OR src IS NOT NULL OR xcod IS NOT NULL
            OR fbclid IS NOT NULL OR gclid IS NOT NULL OR ttclid IS NOT NULL OR click_id IS NOT NULL)
       ORDER BY CASE WHEN utm_campaign IS NOT NULL OR src IS NOT NULL OR xcod IS NOT NULL THEN 0 ELSE 1 END ASC,
                occurred_at DESC LIMIT 1`,
      [dashboardId, visitorId, beforeIso, since]);
  }
  async touchesInWindow(dashboardId: string, visitorId: string, windowDays: number, beforeIso: string) {
    const since = new Date(new Date(beforeIso).getTime() - windowDays * 24 * 3600 * 1000).toISOString();
    return this.db.all(
      `SELECT * FROM touches WHERE dashboard_id = ? AND visitor_id = ?
       AND occurred_at <= ? AND occurred_at >= ?
       AND (utm_campaign IS NOT NULL OR utm_source IS NOT NULL OR src IS NOT NULL OR xcod IS NOT NULL
            OR fbclid IS NOT NULL OR gclid IS NOT NULL OR ttclid IS NOT NULL OR click_id IS NOT NULL)
       ORDER BY occurred_at ASC LIMIT 50`,
      [dashboardId, visitorId, beforeIso, since]);
  }
  async recordEvent(dashboardId: string, e: {
    eventId: string; eventName: string; occurredAt: string; visitorId: string | null;
    valueCents: number | null; currency: string | null; tracking: TrackingParameters; payload: unknown;
  }): Promise<boolean> {
    const res = await this.db.run(
      `INSERT INTO events (id, dashboard_id, event_id, event_name, occurred_at, visitorId_placeholder,
       value_cents, currency, utm_source, utm_campaign, utm_medium, utm_content, utm_term, payload_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(dashboard_id,event_name,event_id) DO NOTHING`
        .replace("visitorId_placeholder", "visitor_id"),
      [randomId(), dashboardId, e.eventId, e.eventName, e.occurredAt, e.visitorId, e.valueCents,
       e.currency, e.tracking.utm_source ?? null, e.tracking.utm_campaign ?? null,
       e.tracking.utm_medium ?? null, e.tracking.utm_content ?? null, e.tracking.utm_term ?? null,
       JSON.stringify(e.payload ?? {}).slice(0, 8000), nowIso()]);
    return res.changes > 0;
  }
  async listEvents(dashboardId: string, limit = 100, eventName?: string | null) {
    if (eventName) {
      return this.db.all(
        `SELECT id, event_id, event_name, occurred_at, visitor_id, value_cents, currency,
         utm_source, utm_campaign, utm_medium, utm_content FROM events
         WHERE dashboard_id = ? AND event_name = ? ORDER BY occurred_at DESC LIMIT ?`,
        [dashboardId, eventName, limit]);
    }
    return this.db.all(
      `SELECT id, event_id, event_name, occurred_at, visitor_id, value_cents, currency,
       utm_source, utm_campaign, utm_medium, utm_content FROM events
       WHERE dashboard_id = ? ORDER BY occurred_at DESC LIMIT ?`, [dashboardId, limit]);
  }

  // ---------- pedidos: ingestão idempotente + máquina de estados + atribuição auditável ----------
  private touchToTracking(touch: any): TrackingParameters {
    return {
      utm_source: touch.utm_source, utm_campaign: touch.utm_campaign,
      utm_medium: touch.utm_medium, utm_content: touch.utm_content, utm_term: touch.utm_term,
      src: touch.src, sck: touch.sck, xcod: touch.xcod,
      fbclid: touch.fbclid, gclid: touch.gclid, ttclid: touch.ttclid, clickId: touch.click_id,
      fbp: touch.fbp, fbc: touch.fbc,
    };
  }

  async upsertOrder(dashboard: any, order: NormalizedOrder): Promise<{ action: string; orderId: string }> {
    const existing = await this.db.get(
      "SELECT * FROM orders WHERE dashboard_id = ? AND platform = ? AND external_order_id = ?",
      [dashboard.id, order.platform, order.orderId]);
    const now = nowIso();
    const windowDays = dashboard.attribution_window_days ?? 30;

    let attribution = attributionFromTracking(order.tracking, "order_utm");
    let visitorId = order.tracking.visitorId ?? order.tracking.sck ?? null;

    if (attribution.attributionSource === "none" && visitorId) {
      const touch = await this.lastTouch(dashboard.id, visitorId, windowDays, order.createdAt);
      if (touch) {
        attribution = attributionFromTracking(this.touchToTracking(touch), "visitor_touch");
      } else {
        const anyTouch = await this.db.get("SELECT id FROM touches WHERE dashboard_id = ? AND visitor_id = ? LIMIT 1", [dashboard.id, visitorId]);
        const anyVis = await this.db.get("SELECT id FROM visitors WHERE dashboard_id = ? AND visitor_id = ? LIMIT 1", [dashboard.id, visitorId]);
        attribution.unattributedReason = anyTouch
          ? "touch_outside_window"
          : (anyVis ? "visitor_without_paid_touch" : "visitor_not_found");
      }
    }

    if (attribution.attributionSource === "none" && (order.customerEmailHash || order.customerPhoneHash)) {
      const stitchedVisitor = await this.findVisitorByIdentity(
        dashboard.id, order.customerEmailHash, order.customerPhoneHash);
      if (stitchedVisitor) {
        if (!visitorId) visitorId = stitchedVisitor;
        const touch = await this.lastTouch(dashboard.id, stitchedVisitor, windowDays, order.createdAt);
        if (touch) {
          attribution = attributionFromTracking(this.touchToTracking(touch), "identity_stitch");
        }
      }
    }

    if (visitorId && (order.customerEmailHash || order.customerPhoneHash)) {
      await this.recordIdentity(dashboard.id, visitorId, order.customerEmailHash, order.customerPhoneHash);
    }

    if (!existing) {
      const id = randomId();
      const inserted = await this.db.run(
        `INSERT INTO orders (
           id, dashboard_id, platform, external_order_id, status, payment_method, currency,
           gross_cents, gateway_fee_cents, net_cents, product_cost_cents, customer_name,
           customer_email_hash, customer_phone_hash, customer_email_masked, products_json, visitor_id,
           traffic_source, campaign_name, campaign_external_id, adset_name, adset_external_id,
           ad_name, ad_external_id, placement, attribution_source, unattributed_reason,
           tracking_json, created_at, approved_at, refunded_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(dashboard_id,platform,external_order_id) DO NOTHING`,
        [
          id, dashboard.id, order.platform, order.orderId, order.status, order.paymentMethod, order.currency,
          order.grossCents, order.gatewayFeeCents, order.netCents, order.productCostCents, order.customerName,
          order.customerEmailHash, order.customerPhoneHash, order.customerEmailMasked,
          JSON.stringify(order.products), visitorId, attribution.trafficSource,
          attribution.campaignName, attribution.campaignExternalId, attribution.adsetName,
          attribution.adsetExternalId, attribution.adName, attribution.adExternalId, attribution.placement,
          attribution.attributionSource, attribution.unattributedReason ?? null,
          JSON.stringify(order.tracking), order.createdAt, order.approvedAt, order.refundedAt ?? null, now,
        ]);
      if (!inserted.changes) return this.upsertOrder(dashboard, order);
      await this.db.run(
        "INSERT INTO order_status_history (id, order_id, from_status, to_status, occurred_at) VALUES (?, ?, NULL, ?, ?)",
        [randomId(), id, order.status, now]);
      return { action: "created", orderId: id };
    }

    if (!canTransition(existing.status, order.status)) {
      return { action: `ignored_invalid_transition:${existing.status}->${order.status}`, orderId: existing.id };
    }
    const sameStatus = existing.status === order.status;
    const nextAttrSource = existing.attribution_source === "none" ? attribution.attributionSource : existing.attribution_source;
    const nextUnattrReason = nextAttrSource === "none"
      ? (attribution.unattributedReason ?? existing.unattributed_reason ?? "missing_tracking_params")
      : null;
    const updated = await this.db.run(
      `UPDATE orders SET status = ?, payment_method = COALESCE(?, payment_method),
       gross_cents = ?, gateway_fee_cents = ?, net_cents = ?, product_cost_cents = ?,
       customer_name = COALESCE(?, customer_name),
       customer_email_hash = COALESCE(?, customer_email_hash),
       customer_phone_hash = COALESCE(?, customer_phone_hash),
       customer_email_masked = COALESCE(?, customer_email_masked),
       products_json = ?, visitor_id = COALESCE(?, visitor_id),
       traffic_source = COALESCE(traffic_source, ?),
       campaign_name = COALESCE(campaign_name, ?), campaign_external_id = COALESCE(campaign_external_id, ?),
       adset_name = COALESCE(adset_name, ?), adset_external_id = COALESCE(adset_external_id, ?),
       ad_name = COALESCE(ad_name, ?), ad_external_id = COALESCE(ad_external_id, ?),
       placement = COALESCE(placement, ?),
       attribution_source = ?,
       unattributed_reason = ?,
       approved_at = COALESCE(approved_at, ?),
       refunded_at = COALESCE(refunded_at, ?),
       updated_at = ?
       WHERE id = ? AND status = ?`,
      [
        order.status, order.paymentMethod, order.grossCents, order.gatewayFeeCents, order.netCents,
        order.productCostCents, order.customerName, order.customerEmailHash, order.customerPhoneHash,
        order.customerEmailMasked, JSON.stringify(order.products), visitorId, attribution.trafficSource,
        attribution.campaignName, attribution.campaignExternalId, attribution.adsetName,
        attribution.adsetExternalId, attribution.adName, attribution.adExternalId, attribution.placement,
        nextAttrSource, nextUnattrReason, order.approvedAt, order.refundedAt ?? null, now,
        existing.id, existing.status,
      ]);
    if (!updated.changes) return this.upsertOrder(dashboard, order);
    if (!sameStatus) {
      await this.db.run(
        "INSERT INTO order_status_history (id, order_id, from_status, to_status, occurred_at) VALUES (?, ?, ?, ?, ?)",
        [randomId(), existing.id, existing.status, order.status, now]);
    }
    return { action: sameStatus ? "updated_idempotent" : "status_changed", orderId: existing.id };
  }

  private buildOrderWhere(dashboardId: string, f?: Partial<ReportFilters>) {
    const clauses = ["dashboard_id = ?"];
    const params: unknown[] = [dashboardId];
    if (f?.fromIso) { clauses.push("created_at >= ?"); params.push(f.fromIso); }
    if (f?.toIso) { clauses.push("created_at <= ?"); params.push(f.toIso); }
    if (f?.status && f.status !== "all") {
      if (f.status === "cancelled_or_refused") {
        clauses.push("status IN ('cancelled','refused')");
      } else if (f.status === "refunded_or_chargeback") {
        clauses.push("status IN ('refunded','chargeback')");
      } else {
        clauses.push("status = ?"); params.push(f.status);
      }
    }
    if (f?.platform && f.platform !== "all") {
      if (f.platform.toLowerCase() === "meta") {
        clauses.push("(lower(platform) = 'meta' OR lower(COALESCE(traffic_source,'')) IN ('meta','facebook','fb','instagram','ig'))");
      } else {
        clauses.push("(lower(platform) = lower(?) OR lower(COALESCE(traffic_source,'')) = lower(?))");
        params.push(f.platform, f.platform);
      }
    }
    if (f?.campaign) {
      clauses.push("(campaign_external_id = ? OR lower(COALESCE(campaign_name,'')) LIKE lower(?))");
      params.push(f.campaign, `%${f.campaign}%`);
    }
    if (f?.ad) {
      clauses.push("(ad_external_id = ? OR lower(COALESCE(ad_name,'')) LIKE lower(?))");
      params.push(f.ad, `%${f.ad}%`);
    }
    if (f?.search) {
      clauses.push("(lower(external_order_id) LIKE lower(?) OR lower(COALESCE(campaign_name,'')) LIKE lower(?) OR lower(COALESCE(customer_name,'')) LIKE lower(?))");
      params.push(`%${f.search}%`, `%${f.search}%`, `%${f.search}%`);
    }
    return { where: clauses.join(" AND "), params };
  }

  private buildSpendWhere(dashboardId: string, fromDate: string, toDate: string, f?: Partial<ReportFilters>) {
    const clauses = ["dashboard_id = ?", "date >= ?", "date <= ?"];
    const params: unknown[] = [dashboardId, fromDate, toDate];
    if (f?.platform && f.platform !== "all") {
      clauses.push("lower(platform) = lower(?)");
      params.push(f.platform);
    }
    if (f?.campaign) {
      clauses.push("(campaign_external_id = ? OR lower(COALESCE(campaign_name,'')) LIKE lower(?))");
      params.push(f.campaign, `%${f.campaign}%`);
    }
    if (f?.ad) {
      clauses.push("(ad_external_id = ? OR lower(COALESCE(ad_name,'')) LIKE lower(?))");
      params.push(f.ad, `%${f.ad}%`);
    }
    return { where: clauses.join(" AND "), params };
  }

  async listOrders(dashboardId: string, limit = 100, filters?: Partial<ReportFilters>) {
    const { where, params } = this.buildOrderWhere(dashboardId, filters);
    return this.db.all(
      `SELECT id, platform, external_order_id, status, payment_method, currency, gross_cents,
       gateway_fee_cents, net_cents, product_cost_cents, customer_name, customer_email_masked,
       products_json, visitor_id, traffic_source, campaign_name, campaign_external_id,
       adset_name, adset_external_id, ad_name, ad_external_id, placement,
       attribution_source, unattributed_reason, capi_status, created_at, approved_at, refunded_at
       FROM orders WHERE ${where} ORDER BY created_at DESC LIMIT ?`,
      [...params, limit]);
  }

  async getOrderDetail(dashboardId: string, orderId: string) {
    const order = await this.db.get(
      `SELECT id, platform, external_order_id, status, payment_method, currency, gross_cents,
       gateway_fee_cents, net_cents, product_cost_cents, customer_name, customer_email_masked,
       products_json, visitor_id, traffic_source, campaign_name, campaign_external_id,
       adset_name, adset_external_id, ad_name, ad_external_id, placement,
       attribution_source, unattributed_reason, capi_status, tracking_json,
       created_at, approved_at, refunded_at, updated_at
       FROM orders WHERE dashboard_id = ? AND id = ?`,
      [dashboardId, orderId]);
    if (!order) return null;
    const [history, touches, capiJob] = await Promise.all([
      this.db.all("SELECT from_status, to_status, occurred_at FROM order_status_history WHERE order_id = ? ORDER BY occurred_at ASC", [orderId]),
      order.visitor_id
        ? this.db.all(
            `SELECT id, occurred_at, utm_source, utm_campaign, utm_medium, utm_content, utm_term,
             src, sck, xcod, fbclid, gclid, ttclid, landing_url, referrer
             FROM touches WHERE dashboard_id = ? AND visitor_id = ? ORDER BY occurred_at ASC LIMIT 25`,
            [dashboardId, order.visitor_id])
        : Promise.resolve([]),
      this.db.get(
        "SELECT id, status, attempts, next_at, last_error, created_at, updated_at FROM jobs WHERE dashboard_id = ? AND kind = 'purchase' AND resource_id = ?",
        [dashboardId, orderId]),
    ]);
    return {
      order: {
        ...order,
        products: JSON.parse(order.products_json || "[]"),
        tracking: JSON.parse(order.tracking_json || "{}"),
      },
      history,
      touches,
      capi_delivery: capiJob,
    };
  }

  // ---------- gasto ----------
  async upsertSpend(dashboardId: string, s: {
    platform: string; date: string; adAccountId?: string | null;
    campaignExternalId?: string | null; campaignName?: string | null;
    adsetExternalId?: string | null; adsetName?: string | null;
    adExternalId?: string | null; adName?: string | null;
    spendCents: number; impressions?: number; clicks?: number;
    pageViews?: number; initiateCheckouts?: number; leads?: number; source?: string;
  }) {
    await this.db.run(
      `INSERT INTO spend_daily (id, dashboard_id, ad_account_id, platform, date,
       campaign_external_id, campaign_name, adset_external_id, adset_name,
       ad_external_id, ad_name, spend_cents, impressions, clicks, page_views,
       initiate_checkouts, leads, source, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(dashboard_id,platform,COALESCE(ad_account_id,''),date,COALESCE(campaign_external_id,''),COALESCE(adset_external_id,''),COALESCE(ad_external_id,''))
       DO UPDATE SET spend_cents = excluded.spend_cents, impressions = excluded.impressions,
       clicks = excluded.clicks, page_views = excluded.page_views,
       initiate_checkouts = excluded.initiate_checkouts, leads = excluded.leads,
       campaign_name = COALESCE(excluded.campaign_name, spend_daily.campaign_name),
       adset_name = COALESCE(excluded.adset_name, spend_daily.adset_name),
       ad_name = COALESCE(excluded.ad_name, spend_daily.ad_name),
       source = excluded.source, updated_at = excluded.updated_at`,
      [randomId(), dashboardId, s.adAccountId ?? null, s.platform, s.date,
       s.campaignExternalId ?? null, s.campaignName ?? null, s.adsetExternalId ?? null,
       s.adsetName ?? null, s.adExternalId ?? null, s.adName ?? null, s.spendCents,
       s.impressions ?? 0, s.clicks ?? 0, s.pageViews ?? 0, s.initiateCheckouts ?? 0,
       s.leads ?? 0, s.source ?? "manual", nowIso()]);
  }

  // ---------- agregados / relatórios / série diária / modelos de atribuição ----------
  async orderAggregate(dashboardId: string, fromIso: string, toIso: string, filters?: Partial<ReportFilters>): Promise<OrderAggregate> {
    const { where, params } = this.buildOrderWhere(dashboardId, { ...filters, fromIso, toIso });
    const r = await this.db.get(
      `SELECT
       COALESCE(SUM(CASE WHEN status='approved' THEN 1 ELSE 0 END),0) AS approved_count,
       COALESCE(SUM(CASE WHEN status='pending' THEN 1 ELSE 0 END),0) AS pending_count,
       COALESCE(SUM(CASE WHEN status='refused' THEN 1 ELSE 0 END),0) AS refused_count,
       COALESCE(SUM(CASE WHEN status='cancelled' THEN 1 ELSE 0 END),0) AS cancelled_count,
       COALESCE(SUM(CASE WHEN status='refunded' THEN 1 ELSE 0 END),0) AS refunded_count,
       COALESCE(SUM(CASE WHEN status='chargeback' THEN 1 ELSE 0 END),0) AS chargeback_count,
       COALESCE(SUM(CASE WHEN status='approved' AND attribution_source<>'none' THEN 1 ELSE 0 END),0) AS attributed_approved,
       COALESCE(SUM(CASE WHEN status='approved' AND attribution_source='none' THEN 1 ELSE 0 END),0) AS unattributed_approved,
       COALESCE(SUM(CASE WHEN status='approved' THEN gross_cents ELSE 0 END),0) AS gross,
       COALESCE(SUM(CASE WHEN status='approved' THEN net_cents ELSE 0 END),0) AS net,
       COALESCE(SUM(CASE WHEN status='pending' THEN net_cents ELSE 0 END),0) AS pending_net,
       COALESCE(SUM(CASE WHEN status='cancelled' THEN gross_cents ELSE 0 END),0) AS cancelled_gross,
       COALESCE(SUM(CASE WHEN status='refused' THEN gross_cents ELSE 0 END),0) AS refused_gross,
       COALESCE(SUM(CASE WHEN status='refunded' THEN gross_cents ELSE 0 END),0) AS refunded,
       COALESCE(SUM(CASE WHEN status='chargeback' THEN gross_cents ELSE 0 END),0) AS chargeback,
       COALESCE(SUM(CASE WHEN status='approved' THEN product_cost_cents ELSE 0 END),0) AS product_cost,
       COALESCE(SUM(CASE WHEN status='approved' THEN gateway_fee_cents ELSE 0 END),0) AS fees
       FROM orders WHERE ${where}`,
      params);
    return {
      approvedCount: Number(r?.approved_count ?? 0),
      pendingCount: Number(r?.pending_count ?? 0),
      refusedCount: Number(r?.refused_count ?? 0),
      cancelledCount: Number(r?.cancelled_count ?? 0),
      refundedCount: Number(r?.refunded_count ?? 0),
      chargebackCount: Number(r?.chargeback_count ?? 0),
      attributedApprovedCount: Number(r?.attributed_approved ?? 0),
      unattributedApprovedCount: Number(r?.unattributed_approved ?? 0),
      grossCents: Number(r?.gross ?? 0),
      netCents: Number(r?.net ?? 0),
      pendingNetCents: Number(r?.pending_net ?? 0),
      cancelledCents: Number(r?.cancelled_gross ?? 0),
      refusedCents: Number(r?.refused_gross ?? 0),
      refundedCents: Number(r?.refunded ?? 0),
      chargebackCents: Number(r?.chargeback ?? 0),
      productCostCents: Number(r?.product_cost ?? 0),
      feesCents: Number(r?.fees ?? 0),
    };
  }

  async spendAggregate(dashboardId: string, fromDate: string, toDate: string, filters?: Partial<ReportFilters>): Promise<SpendAggregate> {
    const { where, params } = this.buildSpendWhere(dashboardId, fromDate, toDate, filters);
    const [r, ev] = await Promise.all([
      this.db.get(
        `SELECT COALESCE(SUM(spend_cents),0) AS spend, COALESCE(SUM(impressions),0) AS impressions,
         COALESCE(SUM(clicks),0) AS clicks, COALESCE(SUM(page_views),0) AS page_views,
         COALESCE(SUM(initiate_checkouts),0) AS initiate_checkouts, COALESCE(SUM(leads),0) AS leads
         FROM spend_daily WHERE ${where}`,
        params),
      this.db.get(
        `SELECT
         COALESCE(SUM(CASE WHEN event_name='PageView' THEN 1 ELSE 0 END),0) AS pv,
         COALESCE(SUM(CASE WHEN event_name='InitiateCheckout' THEN 1 ELSE 0 END),0) AS ic,
         COALESCE(SUM(CASE WHEN event_name='Lead' THEN 1 ELSE 0 END),0) AS ld
         FROM events WHERE dashboard_id = ? AND occurred_at >= ? AND occurred_at <= ?`,
        [dashboardId, `${fromDate}T00:00:00.000Z`, `${toDate}T23:59:59.999Z`]),
    ]);
    return {
      spendCents: Number(r?.spend ?? 0),
      impressions: Number(r?.impressions ?? 0),
      clicks: Number(r?.clicks ?? 0),
      pageViews: Math.max(Number(r?.page_views ?? 0), Number(ev?.pv ?? 0)),
      initiateCheckouts: Math.max(Number(r?.initiate_checkouts ?? 0), Number(ev?.ic ?? 0)),
      leads: Math.max(Number(r?.leads ?? 0), Number(ev?.ld ?? 0)),
    };
  }

  async dailySeries(dashboardId: string, fromIso: string, toIso: string, fromDate: string, toDate: string, filters?: Partial<ReportFilters>) {
    const orderFilter = this.buildOrderWhere(dashboardId, { ...filters, fromIso, toIso });
    const spendFilter = this.buildSpendWhere(dashboardId, fromDate, toDate, filters);
    const [orderDays, spendDays] = await Promise.all([
      this.db.all(
        `SELECT SUBSTR(created_at, 1, 10) AS date,
         COALESCE(SUM(CASE WHEN status='approved' THEN 1 ELSE 0 END),0) AS approved_count,
         COALESCE(SUM(CASE WHEN status='pending' THEN 1 ELSE 0 END),0) AS pending_count,
         COALESCE(SUM(CASE WHEN status='approved' THEN gross_cents ELSE 0 END),0) AS gross_cents,
         COALESCE(SUM(CASE WHEN status='approved' THEN net_cents ELSE 0 END),0) AS net_cents,
         COALESCE(SUM(CASE WHEN status='approved' THEN product_cost_cents ELSE 0 END),0) AS product_cost_cents
         FROM orders WHERE ${orderFilter.where}
         GROUP BY SUBSTR(created_at, 1, 10)`,
        orderFilter.params),
      this.db.all(
        `SELECT date, COALESCE(SUM(spend_cents),0) AS spend_cents,
         COALESCE(SUM(clicks),0) AS clicks, COALESCE(SUM(impressions),0) AS impressions
         FROM spend_daily WHERE ${spendFilter.where}
         GROUP BY date`,
        spendFilter.params),
    ]);
    const byDate = new Map<string, any>();
    for (const s of spendDays) {
      byDate.set(s.date, {
        date: s.date, approved_count: 0, pending_count: 0, gross_cents: 0, net_cents: 0,
        product_cost_cents: 0, spend_cents: Number(s.spend_cents ?? 0),
        clicks: Number(s.clicks ?? 0), impressions: Number(s.impressions ?? 0),
      });
    }
    for (const o of orderDays) {
      const cur = byDate.get(o.date) ?? {
        date: o.date, approved_count: 0, pending_count: 0, gross_cents: 0, net_cents: 0,
        product_cost_cents: 0, spend_cents: 0, clicks: 0, impressions: 0,
      };
      cur.approved_count += Number(o.approved_count ?? 0);
      cur.pending_count += Number(o.pending_count ?? 0);
      cur.gross_cents += Number(o.gross_cents ?? 0);
      cur.net_cents += Number(o.net_cents ?? 0);
      cur.product_cost_cents += Number(o.product_cost_cents ?? 0);
      byDate.set(o.date, cur);
    }
    return [...byDate.values()]
      .sort((a, b) => String(a.date).localeCompare(String(b.date)))
      .map((d) => ({
        ...d,
        profit_cents: d.net_cents - d.spend_cents - d.product_cost_cents,
        roas_net: div(d.net_cents, d.spend_cents),
      }));
  }

  /** Quebra por campanha/conjunto/anúncio cruzando gasto e vendas aprovadas, com suporte a modelos last_touch, first_touch e linear. */
  async breakdown(
    dashboardId: string,
    fromIso: string,
    toIso: string,
    fromDate: string,
    toDate: string,
    filters?: Partial<ReportFilters>,
  ) {
    const model: AttributionModel = filters?.model ?? "last_touch";
    const spendFilter = this.buildSpendWhere(dashboardId, fromDate, toDate, filters);
    const spend = await this.db.all(
      `SELECT platform, campaign_external_id, campaign_name, adset_external_id, adset_name,
       ad_external_id, ad_name, SUM(spend_cents) AS spend_cents, SUM(impressions) AS impressions,
       SUM(clicks) AS clicks FROM spend_daily
       WHERE ${spendFilter.where}
       GROUP BY platform, campaign_external_id, campaign_name, adset_external_id, adset_name, ad_external_id, ad_name`,
      spendFilter.params);

    const network=(r:any)=> {
      const raw=String(r.traffic_source ?? r.platform ?? "").toLowerCase();
      return ["facebook","fb","instagram","ig","meta"].includes(raw) ? "meta" : raw;
    };
    const key = (r: any) => [network(r),
      r.campaign_external_id ?? r.campaign_name ?? "(sem campanha)",
      r.adset_external_id ?? r.adset_name ?? "",
      r.ad_external_id ?? r.ad_name ?? "",
    ].join("::");

    const nameKey = (r: any) => [network(r),
      String(r.campaign_external_id ?? r.campaign_name ?? "(sem campanha)").trim().toLowerCase(),
      String(r.adset_name ?? r.adset_external_id ?? "").trim().toLowerCase(),
      String(r.ad_name ?? r.ad_external_id ?? "").trim().toLowerCase(),
    ].join("::");

    const map = new Map<string, any>();
    const nameIndex = new Map<string, string>();
    const resolveKey = (r: any): string => {
      const k = key(r);
      if (map.has(k)) return k;
      const nk = nameKey(r);
      const existingKey = nameIndex.get(nk);
      if (existingKey && map.has(existingKey)) {
        const ex = map.get(existingKey);
        const adsetCompatible = !ex.adset_external_id || !r.adset_external_id || ex.adset_external_id === r.adset_external_id;
        const adCompatible = !ex.ad_external_id || !r.ad_external_id || ex.ad_external_id === r.ad_external_id;
        if (adsetCompatible && adCompatible) return existingKey;
      }
      nameIndex.set(nk, k);
      return k;
    };
    for (const s of spend) {
      const k = resolveKey(s);
      const existing = map.get(k);
      if (existing) {
        existing.spend_cents += Number(s.spend_cents ?? 0);
        existing.impressions += Number(s.impressions ?? 0);
        existing.clicks += Number(s.clicks ?? 0);
        if (s.campaign_name) existing.campaign_name = s.campaign_name;
        if (s.adset_name) existing.adset_name = s.adset_name;
        if (s.ad_name) existing.ad_name = s.ad_name;
      } else {
        map.set(k, {
          ...s,
          spend_cents: Number(s.spend_cents ?? 0),
          impressions: Number(s.impressions ?? 0),
          clicks: Number(s.clicks ?? 0),
          approved_count: 0,
          pending_count: 0,
          refunded_count: 0,
          gross_cents: 0,
          net_cents: 0,
          product_cost_cents: 0,
        });
      }
    }

    const addSaleCredit = (
      rowLike: any, countWeight: number, status: string, grossShare: number, netShare: number, prodCostShare: number,
    ) => {
      const k = resolveKey(rowLike);
      const row = map.get(k) ?? {
        platform: rowLike.traffic_source ?? rowLike.platform,
        campaign_external_id: rowLike.campaign_external_id ?? null,
        campaign_name: rowLike.campaign_name ?? null,
        adset_external_id: rowLike.adset_external_id ?? null,
        adset_name: rowLike.adset_name ?? null,
        ad_external_id: rowLike.ad_external_id ?? null,
        ad_name: rowLike.ad_name ?? null,
        spend_cents: 0, impressions: 0, clicks: 0,
        approved_count: 0, pending_count: 0, refunded_count: 0,
        gross_cents: 0, net_cents: 0, product_cost_cents: 0,
      };
      if (rowLike.campaign_name && !row.campaign_name) row.campaign_name = rowLike.campaign_name;
      if (rowLike.adset_name && !row.adset_name) row.adset_name = rowLike.adset_name;
      if (rowLike.ad_name && !row.ad_name) row.ad_name = rowLike.ad_name;
      if (status === "approved") {
        row.approved_count = Math.round((row.approved_count + countWeight) * 10000) / 10000;
        row.gross_cents += grossShare;
        row.net_cents += netShare;
        row.product_cost_cents += prodCostShare;
      } else if (status === "pending") {
        row.pending_count = Math.round((row.pending_count + countWeight) * 10000) / 10000;
      } else if (status === "refunded" || status === "chargeback") {
        row.refunded_count = Math.round((row.refunded_count + countWeight) * 10000) / 10000;
      }
      map.set(k, row);
    };

    const orderFilter = this.buildOrderWhere(dashboardId, { ...filters, fromIso, toIso });
    if (model === "last_touch") {
      const sales = await this.db.all(
        `SELECT status, traffic_source, campaign_external_id, campaign_name, adset_external_id, adset_name,
         ad_external_id, ad_name, COUNT(*) AS cnt, SUM(gross_cents) AS gross_cents,
         SUM(net_cents) AS net_cents, SUM(product_cost_cents) AS product_cost_cents
         FROM orders WHERE ${orderFilter.where}
         GROUP BY status, traffic_source, campaign_external_id, campaign_name, adset_external_id, adset_name, ad_external_id, ad_name`,
        orderFilter.params);
      for (const s of sales) {
        if (!["approved", "pending", "refunded", "chargeback"].includes(s.status)) continue;
        const cnt = Number(s.cnt ?? 0);
        if (s.status === "approved") {
          const k = resolveKey(s);
          const row = map.get(k) ?? {
            platform: s.traffic_source, campaign_external_id: s.campaign_external_id,
            campaign_name: s.campaign_name, adset_external_id: s.adset_external_id,
            adset_name: s.adset_name, ad_external_id: s.ad_external_id, ad_name: s.ad_name,
            spend_cents: 0, impressions: 0, clicks: 0,
            approved_count: 0, pending_count: 0, refunded_count: 0,
            gross_cents: 0, net_cents: 0, product_cost_cents: 0,
          };
          row.approved_count += cnt;
          row.gross_cents += Number(s.gross_cents ?? 0);
          row.net_cents += Number(s.net_cents ?? 0);
          row.product_cost_cents += Number(s.product_cost_cents ?? 0);
          map.set(k, row);
        } else {
          addSaleCredit(s, cnt, s.status, 0, 0, 0);
        }
      }
    } else {
      const dash = await this.dashboardById(dashboardId);
      const winDays = dash?.attribution_window_days ?? 30;
      const rawOrders = await this.db.all(
        `SELECT id, status, visitor_id, created_at, gross_cents, net_cents, product_cost_cents,
         traffic_source, campaign_external_id, campaign_name, adset_external_id, adset_name, ad_external_id, ad_name
         FROM orders WHERE ${orderFilter.where} AND status IN ('approved','pending','refunded','chargeback') LIMIT 2001`,
        orderFilter.params);
      if (rawOrders.length > 2000) throw new Error("report_budget_exceeded");
      // One scoped query instead of N queries per order (D1 Free allows only 50 queries/invocation).
      const earliest=rawOrders.reduce((time,o)=>Math.min(time,Date.parse(o.created_at)),Date.parse(toIso));
      const minTouch=new Date(earliest-winDays*86400000).toISOString();
      const rawTouches = rawOrders.length ? await this.db.all(
        `SELECT t.* FROM touches t JOIN (SELECT DISTINCT visitor_id FROM orders WHERE ${orderFilter.where} AND visitor_id IS NOT NULL) v
          ON v.visitor_id=t.visitor_id WHERE t.dashboard_id=? AND t.occurred_at>=? AND t.occurred_at<=?
          AND (t.utm_campaign IS NOT NULL OR t.utm_source IS NOT NULL OR t.src IS NOT NULL OR t.xcod IS NOT NULL OR t.fbclid IS NOT NULL OR t.gclid IS NOT NULL OR t.ttclid IS NOT NULL OR t.click_id IS NOT NULL)
          ORDER BY t.occurred_at ASC LIMIT 20001`,[...orderFilter.params,dashboardId,minTouch,toIso]) : [];
      if(rawTouches.length>20000)throw new Error("report_budget_exceeded");
      const byVisitor=new Map<string,any[]>();
      for(const touch of rawTouches){const list=byVisitor.get(touch.visitor_id)??[];list.push(touch);byVisitor.set(touch.visitor_id,list);}
      for (const o of rawOrders) {
        const since=new Date(Date.parse(o.created_at)-winDays*86400000).toISOString();
        const touches=(byVisitor.get(o.visitor_id)??[]).filter(t=>t.occurred_at>=since && t.occurred_at<=o.created_at);
        if(touches.length>1000)throw new Error("report_budget_exceeded");
        if (!touches.length) {
          addSaleCredit(o, 1, o.status, Number(o.gross_cents), Number(o.net_cents), Number(o.product_cost_cents));
          continue;
        }
        if (model === "first_touch") {
          const attr = attributionFromTracking(this.touchToTracking(touches[0]), "visitor_touch");
          addSaleCredit({
            traffic_source: attr.trafficSource,
            campaign_external_id: attr.campaignExternalId, campaign_name: attr.campaignName,
            adset_external_id: attr.adsetExternalId, adset_name: attr.adsetName,
            ad_external_id: attr.adExternalId, ad_name: attr.adName,
          }, 1, o.status, Number(o.gross_cents), Number(o.net_cents), Number(o.product_cost_cents));
        } else {
          // linear: divide crédito igualmente garantindo soma exata em centavos no último toque
          const n = touches.length;
          let remGross = Number(o.gross_cents);
          let remNet = Number(o.net_cents);
          let remCost = Number(o.product_cost_cents);
          let remWeight = 1;
          for (let i = 0; i < n; i++) {
            const attr = attributionFromTracking(this.touchToTracking(touches[i]), "visitor_touch");
            const isLast = i === n - 1;
            const g = isLast ? remGross : Math.floor(Number(o.gross_cents) / n);
            const net = isLast ? remNet : Math.floor(Number(o.net_cents) / n);
            const c = isLast ? remCost : Math.floor(Number(o.product_cost_cents) / n);
            const w = isLast ? remWeight : Math.round((1 / n) * 10000) / 10000;
            remGross -= g; remNet -= net; remCost -= c; remWeight = Math.max(0, Math.round((remWeight - w) * 10000) / 10000);
            addSaleCredit({
              traffic_source: attr.trafficSource,
              campaign_external_id: attr.campaignExternalId, campaign_name: attr.campaignName,
              adset_external_id: attr.adsetExternalId, adset_name: attr.adsetName,
              ad_external_id: attr.adExternalId, ad_name: attr.adName,
            }, w, o.status, g, net, c);
          }
        }
      }
    }

    return [...map.values()].map((r) => {
      const profitCents = r.net_cents - r.spend_cents - (r.product_cost_cents ?? 0);
      return {
        ...r,
        roas_gross: div(r.gross_cents, r.spend_cents),
        roas_net: div(r.net_cents, r.spend_cents),
        roi: div(profitCents, r.spend_cents),
        cpa_cents: r.approved_count ? Math.round(r.spend_cents / r.approved_count) : null,
        cpc_cents: r.clicks ? Math.round(r.spend_cents / r.clicks) : null,
        ctr: div(r.clicks, r.impressions),
        profit_cents: profitCents,
      };
    }).sort((a, b) => b.profit_cents - a.profit_cents);
  }

  // ---------- diagnóstico de rastreamento e integrações ----------
  async getDiagnostics(dashboardId: string, metaOAuthConfigured: boolean) {
    const [
      settings,
      metaConn,
      adAccounts,
      syncStates,
      touchStats,
      eventStats,
      orderStats,
      unattributedReasons,
      capiStats,
      jobStats,
      tokenStats,
      webhookEndpoints,
      webhookLogs,
    ] = await Promise.all([
      this.db.get(
        "SELECT origins_json, pixel_id, capi_enabled, test_event_code, updated_at, CASE WHEN capi_token IS NULL THEN 0 ELSE 1 END AS has_capi_token FROM integration_settings WHERE dashboard_id = ?",
        [dashboardId]),
      this.db.get(
        "SELECT id, meta_user_id, meta_user_name, auth_mode, token_expires_at, scopes, discovered_accounts_json, updated_at FROM meta_connections WHERE dashboard_id = ?",
        [dashboardId]),
      this.listAdAccounts(dashboardId),
      this.db.all("SELECT s.*, a.name AS account_name, a.external_id FROM meta_sync_state s JOIN ad_accounts a ON a.id = s.ad_account_id WHERE a.dashboard_id = ?", [dashboardId]),
      this.db.get("SELECT COUNT(*) AS total, MAX(occurred_at) AS last_at FROM touches WHERE dashboard_id = ?", [dashboardId]),
      this.db.get("SELECT COUNT(*) AS total, MAX(occurred_at) AS last_at FROM events WHERE dashboard_id = ?", [dashboardId]),
      this.db.get(
        `SELECT COUNT(*) AS total,
         COALESCE(SUM(CASE WHEN status='approved' THEN 1 ELSE 0 END),0) AS approved,
         COALESCE(SUM(CASE WHEN status='approved' AND attribution_source<>'none' THEN 1 ELSE 0 END),0) AS attributed
         FROM orders WHERE dashboard_id = ?`,
        [dashboardId]),
      this.db.all(
        `SELECT COALESCE(unattributed_reason,'missing_tracking_params') AS reason, COUNT(*) AS count
         FROM orders WHERE dashboard_id = ? AND attribution_source = 'none'
         GROUP BY COALESCE(unattributed_reason,'missing_tracking_params')`,
        [dashboardId]),
      this.db.all(
        "SELECT capi_status, COUNT(*) AS count FROM orders WHERE dashboard_id = ? AND status = 'approved' GROUP BY capi_status",
        [dashboardId]),
      this.db.all(
        "SELECT kind, status, COUNT(*) AS count FROM jobs WHERE dashboard_id = ? GROUP BY kind, status",
        [dashboardId]),
      this.db.get("SELECT COUNT(*) AS active_tokens, MAX(last_used_at) AS last_used_at FROM api_tokens WHERE dashboard_id = ? AND revoked_at IS NULL", [dashboardId]),
      this.listWebhookEndpoints(dashboardId),
      this.listWebhookLogs(dashboardId, 25),
    ]);

    const origins = settings ? JSON.parse(settings.origins_json || "[]") : [];
    const approved = Number(orderStats?.approved ?? 0);
    const attributed = Number(orderStats?.attributed ?? 0);

    return {
      tracker: {
        origins_configured: origins.length,
        origins,
        total_touches: Number(touchStats?.total ?? 0),
        last_touch_at: touchStats?.last_at ?? null,
        total_events: Number(eventStats?.total ?? 0),
        last_event_at: eventStats?.last_at ?? null,
        status: (Number(touchStats?.total ?? 0) > 0 || Number(eventStats?.total ?? 0) > 0)
          ? "receiving"
          : (origins.length > 0 ? "waiting_first_event" : "origins_not_configured"),
      },
      attribution: {
        total_orders: Number(orderStats?.total ?? 0),
        approved_orders: approved,
        attributed_approved: attributed,
        attribution_rate: div(attributed, approved),
        unattributed_reasons: unattributedReasons,
      },
      webhooks: {
        active_api_tokens: Number(tokenStats?.active_tokens ?? 0),
        last_token_used_at: tokenStats?.last_used_at ?? null,
        endpoints: webhookEndpoints,
        recent_logs: webhookLogs,
      },
      capi: {
        enabled: Boolean(settings?.capi_enabled),
        pixel_id: settings?.pixel_id ?? null,
        has_token: Boolean(settings?.has_capi_token),
        test_event_code: settings?.test_event_code ?? null,
        order_statuses: capiStats,
        job_counts: jobStats,
      },
      meta_ads: {
        oauth_server_configured: metaOAuthConfigured,
        connection: metaConn
          ? {
              ...metaConn,
              discovered_accounts: JSON.parse(metaConn.discovered_accounts_json || "[]"),
              discovered_accounts_json: undefined,
            }
          : null,
        ad_accounts: adAccounts,
        sync_states: syncStates,
      },
    };
  }

  // ---------- LGPD: exportação, exclusão/anonimização de titular e retenção ----------
  async exportSubjectData(dashboardId: string, query: {
    emailHash?: string | null; phoneHash?: string | null; visitorId?: string | null;
  }) {
    const visitorIds = new Set<string>();
    if (query.visitorId) visitorIds.add(query.visitorId);
    const matchedVisitor = await this.findVisitorByIdentity(dashboardId, query.emailHash, query.phoneHash);
    if (matchedVisitor) visitorIds.add(matchedVisitor);

    const orderClauses: string[] = [];
    const orderParams: unknown[] = [dashboardId];
    if (query.emailHash) { orderClauses.push("customer_email_hash = ?"); orderParams.push(query.emailHash); }
    if (query.phoneHash) { orderClauses.push("customer_phone_hash = ?"); orderParams.push(query.phoneHash); }
    if (query.visitorId) { orderClauses.push("visitor_id = ?"); orderParams.push(query.visitorId); }
    if (!orderClauses.length) return { orders: [], touches: [], events: [] };

    const orders = await this.db.all(
      `SELECT id, platform, external_order_id, status, payment_method, currency, gross_cents, net_cents,
       customer_email_masked, visitor_id, traffic_source, campaign_name, attribution_source, created_at, approved_at
       FROM orders WHERE dashboard_id = ? AND (${orderClauses.join(" OR ")}) ORDER BY created_at DESC`,
      orderParams);
    for (const o of orders) if (o.visitor_id) visitorIds.add(o.visitor_id);

    const touches: any[] = [];
    const events: any[] = [];
    for (const vid of visitorIds) {
      const [t, e] = await Promise.all([
        this.db.all(
          "SELECT id, visitor_id, occurred_at, utm_source, utm_campaign, utm_medium, utm_content, landing_url FROM touches WHERE dashboard_id = ? AND visitor_id = ?",
          [dashboardId, vid]),
        this.db.all(
          "SELECT id, event_id, event_name, occurred_at, visitor_id, value_cents, currency FROM events WHERE dashboard_id = ? AND visitor_id = ?",
          [dashboardId, vid]),
      ]);
      touches.push(...t);
      events.push(...e);
    }
    return { exported_at: nowIso(), dashboard_id: dashboardId, orders, touches, events };
  }

  async eraseSubjectData(dashboardId: string, query: {
    emailHash?: string | null; phoneHash?: string | null; visitorId?: string | null;
  }) {
    const visitorIds = new Set<string>();
    if (query.visitorId) visitorIds.add(query.visitorId);
    const matchedVisitor = await this.findVisitorByIdentity(dashboardId, query.emailHash, query.phoneHash);
    if (matchedVisitor) visitorIds.add(matchedVisitor);

    const orderClauses: string[] = [];
    const orderParams: unknown[] = [dashboardId];
    if (query.emailHash) { orderClauses.push("customer_email_hash = ?"); orderParams.push(query.emailHash); }
    if (query.phoneHash) { orderClauses.push("customer_phone_hash = ?"); orderParams.push(query.phoneHash); }
    if (query.visitorId) { orderClauses.push("visitor_id = ?"); orderParams.push(query.visitorId); }
    if (!orderClauses.length) return { ordersAnonymized: 0, touchesDeleted: 0, eventsDeleted: 0 };

    const matchingOrders = await this.db.all<{ id: string; platform: string; external_order_id: string; visitor_id: string | null }>(
      `SELECT id, platform, external_order_id, visitor_id FROM orders WHERE dashboard_id = ? AND (${orderClauses.join(" OR ")})`,
      orderParams);
    for (const o of matchingOrders) {
      if (o.visitor_id) visitorIds.add(o.visitor_id);
      await this.db.run(
        "DELETE FROM conversion_intents WHERE dashboard_id = ? AND platform = ? AND external_order_id = ?",
        [dashboardId, o.platform, o.external_order_id]);
      await this.db.run(
        "UPDATE jobs SET status = CASE WHEN status IN ('pending','dead','processing') THEN 'cancelled' ELSE status END, payload_json = '{}', updated_at = ? WHERE dashboard_id = ? AND kind = 'purchase' AND resource_id = ?",
        [nowIso(), dashboardId, o.id]);
    }

    const anonRes = await this.db.run(
      `UPDATE orders SET
         customer_name = NULL,
         customer_email_hash = NULL,
         customer_phone_hash = NULL,
         customer_email_masked = '[anonimizado-lgpd]',
         visitor_id = NULL,
         tracking_json = '{}',
         capi_status = CASE WHEN capi_status = 'sent' THEN 'sent' ELSE 'cancelled' END,
         updated_at = ?
       WHERE dashboard_id = ? AND (${orderClauses.join(" OR ")})`,
      [nowIso(), ...orderParams]);

    if (query.emailHash) {
      await this.db.run(
        "DELETE FROM visitor_identities WHERE dashboard_id = ? AND identity_type = 'email' AND identity_hash = ?",
        [dashboardId, query.emailHash]);
    }
    if (query.phoneHash) {
      await this.db.run(
        "DELETE FROM visitor_identities WHERE dashboard_id = ? AND identity_type = 'phone' AND identity_hash = ?",
        [dashboardId, query.phoneHash]);
    }

    let touchesDeleted = 0;
    let eventsDeleted = 0;
    for (const vid of visitorIds) {
      const t = await this.db.run("DELETE FROM touches WHERE dashboard_id = ? AND visitor_id = ?", [dashboardId, vid]);
      const e = await this.db.run("DELETE FROM events WHERE dashboard_id = ? AND visitor_id = ?", [dashboardId, vid]);
      await this.db.run("DELETE FROM visitors WHERE dashboard_id = ? AND visitor_id = ?", [dashboardId, vid]);
      await this.db.run("DELETE FROM visitor_identities WHERE dashboard_id = ? AND visitor_id = ?", [dashboardId, vid]);
      touchesDeleted += t.changes;
      eventsDeleted += e.changes;
    }
    return {
      ordersAnonymized: anonRes.changes,
      touchesDeleted,
      eventsDeleted,
    };
  }

  async purgeExpiredData() {
    const now = nowIso();
    await this.db.run("DELETE FROM sessions WHERE expires_at <= ?", [now]);
    await this.db.run("DELETE FROM password_resets WHERE expires_at <= ?", [now]);
    await this.db.run("DELETE FROM meta_oauth_states WHERE expires_at <= ?", [now]);
    await this.db.run("DELETE FROM rate_limits WHERE reset_at <= ?", [now]);
    const dashboards = await this.db.all<{ id: string; retention_days: number }>(
      "SELECT id, retention_days FROM dashboards");
    for (const d of dashboards) {
      const days = Math.max(7, Number(d.retention_days ?? 365));
      const cutoff = new Date(Date.now() - days * 86400_000).toISOString();
      await this.db.run("DELETE FROM touches WHERE dashboard_id = ? AND occurred_at < ?", [d.id, cutoff]);
      await this.db.run("DELETE FROM events WHERE dashboard_id = ? AND occurred_at < ?", [d.id, cutoff]);
      await this.db.run("DELETE FROM webhook_logs WHERE dashboard_id = ? AND created_at < ?", [d.id, cutoff]);
      await this.db.run("DELETE FROM conversion_intents WHERE dashboard_id = ? AND created_at < ?", [d.id, cutoff]);
    }
  }

  // ---------- uso / limites / auditoria ----------
  async incrementUsage(dashboardId: string, metric: string, by = 1) {
    await this.db.run(
      `INSERT INTO usage_counters (dashboard_id, date, metric, count) VALUES (?, ?, ?, ?)
       ON CONFLICT(dashboard_id, date, metric) DO UPDATE SET count = count + excluded.count`,
      [dashboardId, todayUtc(), metric, by]);
  }
  async usageToday(dashboardId: string) {
    const rows = await this.db.all(
      "SELECT metric, count FROM usage_counters WHERE dashboard_id = ? AND date = ?",
      [dashboardId, todayUtc()]);
    const out: Record<string, number> = {};
    for (const r of rows) out[r.metric] = r.count;
    return out;
  }
  async audit(accountId: string | null, userId: string | null, action: string, detail: unknown) {
    await this.db.run(
      "INSERT INTO audit_log (id, account_id, user_id, action, detail_json, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      [randomId(), accountId, userId, action, JSON.stringify(detail ?? {}).slice(0, 4000), nowIso()]);
  }
}
