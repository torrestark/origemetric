// Aplicação HTTP (fetch handler) compartilhada entre Cloudflare Workers e Node.
import { Repository, nowIso, todayUtc, type ReportFilters } from "./db/repository.ts";
import { summarize } from "./core/metrics.ts";
import { normalizeOrder } from "./core/orders.ts";
import {
  gatewaySpecById, parseGatewayWebhook, SUPPORTED_GATEWAYS, verifyGatewaySignature,
} from "./core/gateways.ts";
import {
  buildUtmUrl, clean, extractTracking, META_UTM_TEMPLATE, UTM_NETWORK_TEMPLATES,
} from "./core/utm.ts";
import {
  decryptSecret, encryptSecret, hashPassword, hashPhone, hashPii, randomId, verifyPassword,
} from "./core/crypto.ts";
import { clientIpFromRequest, RateLimiter } from "./core/rate-limit.ts";
import { ensurePurchaseJob, processJobs, saveConversionIntent, scheduleSync } from "./jobs.ts";
import { MetaClient } from "./meta/client.ts";
import type { AttributionModel } from "./core/types.ts";

export interface RateLimitConfig {
  loginMax?: number;
  loginWindowSec?: number;
  registerMax?: number;
  registerWindowSec?: number;
  resetMax?: number;
  resetWindowSec?: number;
  collectMax?: number;
  collectWindowSec?: number;
  webhookMax?: number;
  webhookWindowSec?: number;
}

export interface AppEnv {
  EVENTS_QUEUE?: { send(body: unknown): Promise<unknown> };
  META_FETCH?: typeof fetch; // injeção de transporte apenas para testes locais
  APP_SECRET?: string; // chave AES-GCM para cifrar tokens de integração
  META_API_VERSION?: string;
  META_APP_ID?: string;
  META_APP_SECRET?: string;
  META_REDIRECT_URI?: string;
  PASSWORD_RESET_WEBHOOK_URL?: string;
  ON_PASSWORD_RESET?: (payload: { email: string; token: string; userId: string }) => void | Promise<void>;
  FREE_LIMITS?: Record<string, number>;
  RATE_LIMITS?: RateLimitConfig;
  RATE_LIMITER?: RateLimiter;
  EXTERNAL_INTEGRATIONS_DISABLED?: string;
}

export const DEFAULT_FREE_LIMITS: Record<string, number> = {
  worker_requests_day: 100_000,
  d1_rows_read_day: 5_000_000,
  d1_rows_written_day: 100_000,
  queue_operations_day: 10_000,
  kv_reads_day: 100_000,
};

export const SECURITY_HEADERS: Record<string, string> = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=()",
  "Content-Security-Policy":
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
};

function withSecurityHeaders(res: Response, isHttps = false): Response {
  const headers = new Headers(res.headers);
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) {
    if (!headers.has(k)) headers.set(k, v);
  }
  if (isHttps && !headers.has("Strict-Transport-Security")) {
    headers.set("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  }
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

const json = (data: unknown, status = 200, extraHeaders: Record<string, string> = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...extraHeaders },
  });

const err = (message: string, status = 400, extraHeaders: Record<string, string> = {}) =>
  json({ error: message }, status, extraHeaders);

async function bodyJson(req: Request): Promise<any> {
  try { return await req.json(); } catch { return null; }
}

function bearer(req: Request): string | null {
  const h = req.headers.get("authorization") ?? "";
  return h.toLowerCase().startsWith("bearer ") ? h.slice(7).trim() : null;
}

function parseCookie(req: Request, name: string): string | null {
  const raw = req.headers.get("cookie");
  if (!raw) return null;
  for (const part of raw.split(";")) {
    const idx = part.indexOf("=");
    if (idx < 0) continue;
    const k = part.slice(0, idx).trim();
    if (k === name) {
      try { return decodeURIComponent(part.slice(idx + 1).trim()); } catch { return null; }
    }
  }
  return null;
}

function buildSessionCookie(token: string | null, isHttps: boolean): string {
  const secure = isHttps ? "; Secure" : "";
  if (!token) {
    return `trk_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure}`;
  }
  return `trk_session=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000${secure}`;
}

function parseFilters(url: URL): ReportFilters {
  const today = todayUtc();
  const rawTo = url.searchParams.get("to");
  const rawFrom = url.searchParams.get("from");
  const to = rawTo && /^\d{4}-\d{2}-\d{2}$/.test(rawTo) ? rawTo : today;
  const from = rawFrom && /^\d{4}-\d{2}-\d{2}$/.test(rawFrom)
    ? rawFrom
    : new Date(Date.now() - 29 * 24 * 3600 * 1000).toISOString().slice(0, 10);
  const rawModel = url.searchParams.get("model");
  const model: AttributionModel =
    rawModel === "first_touch" || rawModel === "linear" ? rawModel : "last_touch";
  return {
    from,
    to,
    fromIso: `${from}T00:00:00.000Z`,
    toIso: `${to}T23:59:59.999Z`,
    platform: clean(url.searchParams.get("platform"), 64),
    campaign: clean(url.searchParams.get("campaign"), 256),
    ad: clean(url.searchParams.get("ad"), 256),
    status: clean(url.searchParams.get("status"), 64),
    search: clean(url.searchParams.get("search"), 128),
    model,
  };
}

/** Escapa célula CSV (RFC-4180) e neutraliza CSV Formula Injection (=, +, -, @, tab, CR). */
export function csvCell(value: unknown): string {
  if (value === null || value === undefined) return "";
  let s = String(value);
  if (/^[=+\-@\t\r]/.test(s) && !/^-\d+(\.\d+)?$/.test(s)) {
    s = "'" + s;
  }
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

function toCsvResponse(filename: string, headers: string[], rows: unknown[][]): Response {
  const lines = [headers.map(csvCell).join(",")];
  for (const row of rows) lines.push(row.map(csvCell).join(","));
  const body = "\uFEFF" + lines.join("\r\n");
  return new Response(body, {
    status: 200,
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="${filename}"`,
      "Cache-Control": "no-store",
    },
  });
}

export function createApp(repo: Repository, env: AppEnv = {}) {
  const limits = { ...DEFAULT_FREE_LIMITS, ...(env.FREE_LIMITS ?? {}) };
  const rlCfg = env.RATE_LIMITS ?? {};
  const limiter = env.RATE_LIMITER ?? new RateLimiter();

  async function resolveAuth(req: Request): Promise<{
    user: any | null;
    token: string | null;
    viaCookie: boolean;
    csrfBlocked?: boolean;
  }> {
    const hdrToken = bearer(req);
    if (hdrToken) {
      return { user: await repo.userBySessionToken(hdrToken), token: hdrToken, viaCookie: false };
    }
    const cookieToken = parseCookie(req, "trk_session");
    if (!cookieToken) return { user: null, token: null, viaCookie: false };

    const method = req.method.toUpperCase();
    if (!["GET", "HEAD", "OPTIONS"].includes(method)) {
      const url = new URL(req.url);
      const origin = req.headers.get("origin");
      const xrw = req.headers.get("x-requested-with");
      const sameOrigin = origin && origin === url.origin;
      const customHeader = xrw === "Tracker";
      if ((origin && !sameOrigin) || (!sameOrigin && !customHeader)) {
        return { user: null, token: null, viaCookie: true, csrfBlocked: true };
      }
    }
    return { user: await repo.userBySessionToken(cookieToken), token: cookieToken, viaCookie: true };
  }

  async function requireUser(req: Request) {
    const auth = await resolveAuth(req);
    if (auth.csrfBlocked) return { csrfError: err("requisição bloqueada por proteção CSRF", 403) };
    return { user: auth.user, token: auth.token };
  }

  async function requireDashboard(req: Request, dashboardId: string, write = false) {
    const auth = await requireUser(req);
    if (auth.csrfError) return { error: auth.csrfError };
    if (!auth.user) return { error: err("não autenticado", 401) };
    const dashboard = await repo.dashboardForUser(auth.user.id, dashboardId);
    if (!dashboard) return { error: err("dashboard não encontrado", 404) };
    if (write && dashboard.member_role === "viewer") return { error: err("sem permissão de escrita", 403) };
    return { user: auth.user, token: auth.token, dashboard };
  }

  async function ingestNormalizedOrder(dashboard: any, gateway: string, order: any, rawPayload: any) {
    if (order.isTest) {
      await repo.recordWebhookLog(dashboard.id, gateway, 200, "validated_test", order.orderId, null);
      return json({ ok: true, test: true, saved: false, platform: order.platform, status: order.status });
    }
    await saveConversionIntent(repo, dashboard.id, order, rawPayload);
    const result = await repo.upsertOrder(dashboard, order);
    await ensurePurchaseJob(repo, dashboard.id, result.orderId);
    if (env.EVENTS_QUEUE) {
      try { await env.EVENTS_QUEUE.send({ type: "drain" }); } catch { /* recuperado pelo Cron */ }
    }
    await repo.incrementUsage(dashboard.id, "orders_ingested");
    await repo.recordWebhookLog(dashboard.id, gateway, 200, result.action, order.orderId, null);
    return json({ ok: true, saved: true, ...result });
  }

  const handle = async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    const isHttps = url.protocol === "https:";
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const method = req.method.toUpperCase();
    const ip = clientIpFromRequest(req);

    try {
      if ((path === "/health" || path === "/healthz" || path === "/readyz") && method === "GET") {
        if (path === "/readyz") await repo.db.get("SELECT 1 AS ok");
        return json({ ok: true, version: "0.4.1", time: nowIso() });
      }
      if (path === "/api/meta/utm-template" && method === "GET") {
        return json({ template: META_UTM_TEMPLATE, presets: UTM_NETWORK_TEMPLATES });
      }
      if (path === "/api/utm/presets" && method === "GET") {
        return json({ presets: UTM_NETWORK_TEMPLATES, gateways: SUPPORTED_GATEWAYS });
      }
      if (path === "/api/utm/build" && method === "POST") {
        const b = await bodyJson(req);
        try {
          const preset = b?.network && UTM_NETWORK_TEMPLATES[String(b.network)]
            ? UTM_NETWORK_TEMPLATES[String(b.network)].query
            : null;
          const built = preset && !b?.custom
            ? buildUtmUrl(String(b?.base_url ?? ""), preset)
            : buildUtmUrl(String(b?.base_url ?? ""), {
                utm_source: b?.utm_source,
                utm_campaign: b?.utm_campaign,
                utm_medium: b?.utm_medium,
                utm_content: b?.utm_content,
                utm_term: b?.utm_term,
                src: b?.src,
                sck: b?.sck,
                xcod: b?.xcod,
              });
          return json({ url: built });
        } catch (e: any) {
          return err(e.message || "URL inválida", 400);
        }
      }

      // ---------- autenticação, sessões e recuperação de senha ----------
      if (path === "/api/auth/register" && method === "POST") {
        const rl = await limiter.checkPersistent(
          repo.db, `reg:${ip}`, rlCfg.registerMax ?? 20, rlCfg.registerWindowSec ?? 600);
        if (!rl.allowed) {
          return err("muitas tentativas de cadastro; aguarde antes de tentar novamente", 429, {
            "Retry-After": String(rl.retryAfterSeconds),
          });
        }
        const b = await bodyJson(req);
        const email = clean(b?.email, 256)?.toLowerCase();
        const password = String(b?.password ?? "");
        if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return err("e-mail inválido");
        if (password.length > 1024) return err("senha longa demais");
        if (password.length < 8) return err("senha precisa de pelo menos 8 caracteres");
        if (await repo.userByEmail(email)) return err("e-mail já cadastrado", 409);
        const { accountId, userId } = await repo.createAccountWithOwner(
          clean(b?.account_name, 128) ?? "Minha operação", email,
          await hashPassword(password), clean(b?.name, 128));
        const dashboard = await repo.createDashboard(accountId, clean(b?.dashboard_name, 128) ?? "Dashboard principal");
        const token = await repo.createSession(userId);
        await repo.audit(accountId, userId, "auth.registered", { dashboardId: dashboard.id });
        return json(
          { token, user: { id: userId, email, name: clean(b?.name, 128) }, account_id: accountId, dashboard },
          201,
          { "Set-Cookie": buildSessionCookie(token, isHttps) },
        );
      }

      if (path === "/api/auth/login" && method === "POST") {
        const b = await bodyJson(req);
        const email = clean(b?.email, 256)?.toLowerCase() ?? "";
        const rl = await limiter.checkPersistent(
          repo.db, `login:${ip}:${email.slice(0, 64)}`, rlCfg.loginMax ?? 15, rlCfg.loginWindowSec ?? 300);
        if (!rl.allowed) {
          return err("muitas tentativas de login; aguarde antes de tentar novamente", 429, {
            "Retry-After": String(rl.retryAfterSeconds),
          });
        }
        const user = await repo.userByEmail(email);
        if (!user || !(await verifyPassword(String(b?.password ?? ""), user.password_hash))) {
          return err("credenciais inválidas", 401);
        }
        const token = await repo.createSession(user.id);
        await repo.audit(null, user.id, "auth.login", {});
        return json(
          { token, user: { id: user.id, email: user.email, name: user.name } },
          200,
          { "Set-Cookie": buildSessionCookie(token, isHttps) },
        );
      }

      if (path === "/api/auth/logout" && method === "POST") {
        const auth = await resolveAuth(req);
        if (auth.csrfBlocked) return err("requisição bloqueada por proteção CSRF", 403);
        if (auth.token) await repo.deleteSession(auth.token);
        return json({ ok: true }, 200, { "Set-Cookie": buildSessionCookie(null, isHttps) });
      }

      if (path === "/api/auth/forgot-password" && method === "POST") {
        const rl = await limiter.checkPersistent(
          repo.db, `reset:${ip}`, rlCfg.resetMax ?? 8, rlCfg.resetWindowSec ?? 600);
        if (!rl.allowed) {
          return err("muitas solicitações de recuperação; aguarde antes de tentar novamente", 429, {
            "Retry-After": String(rl.retryAfterSeconds),
          });
        }
        const b = await bodyJson(req);
        const email = clean(b?.email, 256)?.toLowerCase();
        if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return err("e-mail inválido");
        const user = await repo.userByEmail(email);
        if (user) {
          const resetToken = await repo.createPasswordReset(user.id, 30);
          await repo.audit(null, user.id, "auth.password_reset_requested", {});
          if (env.ON_PASSWORD_RESET) {
            await env.ON_PASSWORD_RESET({ email: user.email, token: resetToken, userId: user.id });
          }
          if (env.PASSWORD_RESET_WEBHOOK_URL) {
            try {
              const resetUrl = `${url.origin}/?reset_token=${encodeURIComponent(resetToken)}`;
              await fetch(env.PASSWORD_RESET_WEBHOOK_URL, {
                method: "POST",
                signal: AbortSignal.timeout(10_000),
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ email: user.email, reset_url: resetUrl, expires_in_minutes: 30 }),
              });
            } catch {
              /* falha de transporte externo não revela existência da conta */
            }
          }
        }
        return json({
          ok: true,
          delivery_configured: Boolean(env.PASSWORD_RESET_WEBHOOK_URL || env.ON_PASSWORD_RESET),
          message: "Se o e-mail estiver cadastrado, o link temporário de redefinição foi gerado.",
        });
      }

      if (path === "/api/auth/reset-password" && method === "POST") {
        const rl = await limiter.checkPersistent(
          repo.db, `reset_consume:${ip}`, rlCfg.resetMax ?? 10, rlCfg.resetWindowSec ?? 600);
        if (!rl.allowed) {
          return err("muitas tentativas; aguarde antes de tentar novamente", 429, {
            "Retry-After": String(rl.retryAfterSeconds),
          });
        }
        const b = await bodyJson(req);
        const token = clean(b?.token, 256);
        const newPassword = String(b?.password ?? "");
        if (!token) return err("token de recuperação obrigatório");
        if (newPassword.length < 8 || newPassword.length > 1024) {
          return err("a nova senha deve ter entre 8 e 1024 caracteres");
        }
        const userId = await repo.consumePasswordReset(token, await hashPassword(newPassword));
        if (!userId) return err("token de recuperação inválido ou expirado", 400);
        await repo.audit(null, userId, "auth.password_reset_completed", {});
        return json({ ok: true });
      }

      if (path === "/api/auth/change-password" && method === "POST") {
        const auth = await requireUser(req);
        if (auth.csrfError) return auth.csrfError;
        if (!auth.user) return err("não autenticado", 401);
        const b = await bodyJson(req);
        const current = String(b?.current_password ?? "");
        const nextPwd = String(b?.new_password ?? "");
        if (nextPwd.length < 8 || nextPwd.length > 1024) {
          return err("a nova senha deve ter entre 8 e 1024 caracteres");
        }
        const fullUser = await repo.userById(auth.user.id);
        if (!fullUser || !(await verifyPassword(current, fullUser.password_hash))) {
          return err("senha atual incorreta", 401);
        }
        await repo.updateUserPassword(auth.user.id, await hashPassword(nextPwd), auth.token);
        await repo.audit(null, auth.user.id, "auth.password_changed", {});
        return json({ ok: true });
      }

      if (path === "/api/auth/revoke-sessions" && method === "POST") {
        const auth = await requireUser(req);
        if (auth.csrfError) return auth.csrfError;
        if (!auth.user) return err("não autenticado", 401);
        await repo.revokeAllUserSessions(auth.user.id, auth.token);
        await repo.audit(null, auth.user.id, "auth.sessions_revoked", {});
        return json({ ok: true });
      }

      if (path === "/api/account" && method === "DELETE") {
        const auth = await requireUser(req);
        if (auth.csrfError) return auth.csrfError;
        if (!auth.user) return err("não autenticado", 401);
        const b = await bodyJson(req);
        const fullUser = await repo.userById(auth.user.id);
        if (!fullUser || !(await verifyPassword(String(b?.password ?? ""), fullUser.password_hash))) {
          return err("confirme sua senha atual para excluir a conta", 401);
        }
        await repo.deleteUserAndOwnedSingleAccounts(auth.user.id);
        return json({ ok: true }, 200, { "Set-Cookie": buildSessionCookie(null, isHttps) });
      }

      if (path === "/api/me" && method === "GET") {
        const auth = await requireUser(req);
        if (!auth.user) return err("não autenticado", 401);
        return json({
          user: auth.user,
          accounts: await repo.accountsForUser(auth.user.id),
          dashboards: await repo.dashboardsForUser(auth.user.id),
        });
      }

      if (env.EXTERNAL_INTEGRATIONS_DISABLED === "true" && (path.includes("/meta/") || path.endsWith("/meta-sync"))) return err("integrações externas desativadas nesta homologação",503);
      // ---------- callback OAuth oficial da Meta ----------
      if (path === "/api/meta/oauth/callback" && method === "GET") {
        const oauthErr = url.searchParams.get("error");
        if (oauthErr) return err("autorização Meta recusada ou cancelada", 400);
        const rawState = clean(url.searchParams.get("state"), 256);
        const code = clean(url.searchParams.get("code"), 2048);
        if (!rawState || !code) return err("parâmetros OAuth state/code ausentes", 400);
        if (!env.META_APP_ID || !env.META_APP_SECRET || !env.APP_SECRET) {
          return err("servidor sem META_APP_ID, META_APP_SECRET ou APP_SECRET configurados", 503);
        }
        const callbackAuth = await resolveAuth(req);
        if (!callbackAuth.user) return err("autenticação necessária para concluir OAuth",401);
        const stateRow = await repo.consumeMetaOAuthState(rawState,callbackAuth.user.id);
        if (!stateRow) return err("state OAuth inválido ou expirado", 400);

        const dash = await repo.dashboardForUser(stateRow.user_id, stateRow.dashboard_id);
        if (!dash || !["owner", "admin"].includes(dash.member_role)) {
          return err("sem permissão administrativa no projeto", 403);
        }

        const exchanged = await MetaClient.exchangeCodeForToken({
          appId: env.META_APP_ID,
          appSecret: env.META_APP_SECRET,
          redirectUri: stateRow.redirect_uri,
          code,
          apiVersion: env.META_API_VERSION,
          fetchImpl: env.META_FETCH,
        });
        const client = new MetaClient({
          accessToken: exchanged.accessToken,
          apiVersion: env.META_API_VERSION,
          fetchImpl: env.META_FETCH,
        });
        const [me, discovered] = await Promise.all([
          client.getMe().catch(() => ({ id: "", name: "Meta OAuth" })),
          client.listAdAccounts(),
        ]);
        const encrypted = await encryptSecret(exchanged.accessToken, env.APP_SECRET);
        const expiresAt = exchanged.expiresInSeconds
          ? new Date(Date.now() + exchanged.expiresInSeconds * 1000).toISOString()
          : null;
        await repo.saveMetaConnection(stateRow.dashboard_id, {
          metaUserId: me.id || null,
          metaUserName: me.name || null,
          authMode: "oauth",
          accessTokenEncrypted: encrypted,
          tokenExpiresAt: expiresAt,
          scopes: "ads_read,business_management",
          discoveredAccounts: discovered,
        });
        await repo.audit(dash.account_id, stateRow.user_id, "meta.oauth.connected", {
          dashboardId: stateRow.dashboard_id,
          discoveredCount: discovered.length,
        });

        const wantsJson = (req.headers.get("accept") ?? "").includes("application/json") ||
          url.searchParams.get("format") === "json";
        if (wantsJson) {
          return json({
            ok: true,
            dashboard_id: stateRow.dashboard_id,
            meta_user: me,
            discovered_accounts: discovered,
          });
        }
        return new Response(null, {
          status: 302,
          headers: {
            Location: `/?meta_oauth=connected&dashboard_id=${encodeURIComponent(stateRow.dashboard_id)}`,
          },
        });
      }

      // ---------- coleta client-side (UTM/toque/evento individual ou lote) ----------
      if (path === "/api/collect" && method === "POST") {
        const b = await bodyJson(req);
        const pubKey = b?.public_key ? String(b.public_key) : "";
        const rl = limiter.checkMemory(
          `collect:${ip}:${pubKey.slice(0, 40)}`, rlCfg.collectMax ?? 300, rlCfg.collectWindowSec ?? 60);
        if (!rl.allowed) {
          return err("limite de coleta excedido; tente novamente em instantes", 429, {
            "Retry-After": String(rl.retryAfterSeconds),
          });
        }
        const dashboard = pubKey ? await repo.dashboardByPublicKey(pubKey) : null;
        if (!dashboard) return err("public_key inválida", 401);
        const visitorId = clean(b?.visitor_id, 128) ?? randomId();
        if (b?.occurred_at && !Number.isFinite(Date.parse(b.occurred_at))) return err("occurred_at inválido", 422);
        const tracking = extractTracking(b?.tracking ?? b?.url ?? {});
        const occurredAt = clean(b?.occurred_at, 40) ?? nowIso();

        let deduplicated = false;
        let anyNewEvent = false;
        const batch: any[] = Array.isArray(b?.events) ? b.events.slice(0, 20) : (b?.event_name ? [b] : []);
        for (const item of batch) {
          if (!item?.event_name) continue;
          const itemTime = item.occurred_at && Number.isFinite(Date.parse(item.occurred_at))
            ? clean(item.occurred_at, 40)!
            : occurredAt;
          const inserted = await repo.recordEvent(dashboard.id, {
            eventId: clean(item.event_id, 128) ?? randomId(),
            eventName: clean(item.event_name, 64)!,
            occurredAt: itemTime,
            visitorId,
            valueCents: Number.isFinite(Number(item.value_cents)) ? Math.round(Number(item.value_cents)) : null,
            currency: clean(item.currency, 3),
            tracking: item.tracking ? extractTracking(item.tracking) : tracking,
            payload: item.payload ?? {},
          });
          if (!inserted) deduplicated = true;
          else anyNewEvent = true;
        }

        if (batch.length === 0 || anyNewEvent) {
          await repo.recordTouch(
            dashboard.id, visitorId, tracking, clean(b?.url, 1024), clean(b?.referrer, 1024), occurredAt);
        }

        if (b?.identify && typeof b.identify === "object" && b.identify.consent === true) {
          const emailHash = await hashPii(b.identify.email);
          const phoneHash = await hashPhone(b.identify.phone);
          await repo.recordIdentity(dashboard.id, visitorId, emailHash, phoneHash);
        }
        await repo.incrementUsage(dashboard.id, "collect_events", Math.max(1, batch.length));
        return json({ ok: true, visitor_id: visitorId, deduplicated });
      }

      // ---------- webhook universal de vendas (/api/ingest/orders) ----------
      if (path === "/api/ingest/orders" && method === "POST") {
        const token = req.headers.get("x-api-token") ?? bearer(req) ?? url.searchParams.get("token");
        if (!token) return err("x-api-token obrigatório", 401);
        const dashboard = await repo.dashboardByApiToken(token);
        if (!dashboard) return err("token inválido ou revogado", 401);
        const rl = limiter.checkMemory(
          `wh:${ip}:${dashboard.id}`, rlCfg.webhookMax ?? 600, rlCfg.webhookWindowSec ?? 60);
        if (!rl.allowed) {
          return err("limite de webhooks excedido", 429, { "Retry-After": String(rl.retryAfterSeconds) });
        }
        const rawText = await req.text();
        if (new TextEncoder().encode(rawText).length > 262_144) return err("payload excede 256 KiB", 413);
        let b: any;
        try { b = JSON.parse(rawText); } catch {
          await repo.recordWebhookLog(dashboard.id, "generic", 400, "invalid_json", null, "invalid_json");
          return err("JSON inválido", 400);
        }
        const endpoint = await repo.webhookEndpointByGateway(dashboard.id, "generic");
        if (endpoint && !endpoint.active) return err("endpoint desativado",403);
        if (endpoint?.secret_encrypted) {
          if (!env.APP_SECRET) return err("APP_SECRET não configurado", 503);
          const secret = await decryptSecret(endpoint.secret_encrypted, env.APP_SECRET);
          const validSig = await verifyGatewaySignature("generic", rawText, req.headers, url, secret);
          if (!validSig) {
            await repo.recordWebhookLog(dashboard.id, "generic", 401, "rejected", null, "invalid_signature");
            return err("assinatura HMAC inválida", 401);
          }
        }
        let order;
        try { order = await normalizeOrder(b); } catch (e: any) {
          await repo.recordWebhookLog(dashboard.id, "generic", 422, "rejected", null, "validation_error");
          return err(e.message, 422);
        }
        return ingestNormalizedOrder(dashboard, "generic", order, b);
      }

      // ---------- webhooks dedicados por gateway (/api/webhooks/:gateway) ----------
      const webhookMatch = path.match(/^\/api\/webhooks\/([a-z0-9_-]+)$/i);
      if (webhookMatch && method === "POST") {
        const gateway = webhookMatch[1].toLowerCase();
        const rawText = await req.text();
        if (new TextEncoder().encode(rawText).length > 262_144) return err("payload excede 256 KiB", 413);

        const apiToken = req.headers.get("x-api-token") ?? bearer(req) ?? url.searchParams.get("token");
        const queryDashId = clean(url.searchParams.get("dashboard_id"), 64);
        let dashboard: any = null;
        if (apiToken) {
          dashboard = await repo.dashboardByApiToken(apiToken);
          if (!dashboard) return err("token inválido ou revogado", 401);
        } else if (queryDashId) {
          dashboard = await repo.dashboardById(queryDashId);
          if (!dashboard) return err("credencial de webhook inválida", 401);
        } else {
          return err("autenticação de webhook obrigatória (token ou assinatura configurada)", 401);
        }

        const rl = limiter.checkMemory(
          `wh:${ip}:${dashboard.id}`, rlCfg.webhookMax ?? 600, rlCfg.webhookWindowSec ?? 60);
        if (!rl.allowed) {
          return err("limite de webhooks excedido", 429, { "Retry-After": String(rl.retryAfterSeconds) });
        }

        const endpoint = await repo.webhookEndpointByGateway(dashboard.id, gateway);
        if (endpoint && !endpoint.active) {
          await repo.recordWebhookLog(dashboard.id, gateway, 403, "rejected", null, "endpoint_disabled");
          return err("endpoint de webhook desativado para este gateway", 403);
        }

        if (endpoint?.secret_encrypted) {
          if (!env.APP_SECRET) return err("APP_SECRET não configurado", 503);
          const secret = await decryptSecret(endpoint.secret_encrypted, env.APP_SECRET);
          const okSig = await verifyGatewaySignature(gateway, rawText, req.headers, url, secret);
          if (!okSig) {
            await repo.recordWebhookLog(dashboard.id, gateway, 401, "rejected", null, "invalid_signature");
            return err("assinatura do webhook inválida", 401);
          }
        } else if (!apiToken) {
          // Sem token de API, a assinatura criptográfica configurada no endpoint é obrigatória.
          await repo.recordWebhookLog(dashboard.id, gateway, 401, "rejected", null, "missing_signature_config");
          return err("assinatura criptográfica obrigatória quando x-api-token não é enviado", 401);
        }

        let payload: any;
        try { payload = JSON.parse(rawText); } catch {
          await repo.recordWebhookLog(dashboard.id, gateway, 400, "rejected", null, "invalid_json");
          return err("JSON inválido", 400);
        }
        let order;
        try {
          order = await parseGatewayWebhook(gateway, payload, req.headers);
        } catch (e: any) {
          await repo.recordWebhookLog(dashboard.id, gateway, 422, "rejected", null, "validation_error");
          return err(e.message, 422);
        }
        return ingestNormalizedOrder(dashboard, gateway, order, payload);
      }

      // ---------- criação de projetos / dashboards ----------
      if (path === "/api/dashboards" && method === "POST") {
        const auth = await requireUser(req);
        if (auth.csrfError) return auth.csrfError;
        if (!auth.user) return err("não autenticado", 401);
        const b = await bodyJson(req);
        const accounts = await repo.accountsForUser(auth.user.id);
        const accountId = clean(b?.account_id, 64) ?? accounts[0]?.id;
        const role = accountId ? await repo.roleInAccount(auth.user.id, accountId) : null;
        if (!accountId || !role) return err("conta não encontrada", 404);
        if (!["owner", "admin"].includes(role)) return err("sem permissão", 403);
        const dashboard = await repo.createDashboard(
          accountId,
          clean(b?.name, 128) ?? "Novo projeto",
          (clean(b?.currency, 3) ?? "BRL").toUpperCase(),
          clean(b?.timezone, 64) ?? "America/Sao_Paulo",
        );
        await repo.audit(accountId, auth.user.id, "dashboard.created", { dashboardId: dashboard.id });
        return json({ dashboard }, 201);
      }

      // ---------- rotas com escopo de dashboard (isolamento multi-tenant absoluto) ----------
      const dashMatch = path.match(/^\/api\/dashboards\/([^/]+)(\/.*)?$/);
      if (dashMatch) {
        const dashboardId = dashMatch[1];
        const rest = dashMatch[2] ?? "";
        const write = method !== "GET";
        const ctx: any = await requireDashboard(req, dashboardId, write);
        if (ctx.error) return ctx.error;
        const { user, dashboard } = ctx;
        const admin = ["owner", "admin"].includes(dashboard.member_role);

        const adminWritePrefixes = ["/members", "/ad-accounts", "/integrations", "/api-tokens", "/webhooks", "/meta", "/privacy"];
        if (write && rest === "" && !admin) return err("sem permissão administrativa", 403);
        if (write && adminWritePrefixes.some((p) => rest === p || rest.startsWith(p + "/")) && !admin) {
          return err("sem permissão administrativa", 403);
        }
        if (rest.startsWith("/privacy/") && !admin) {
          return err("sem permissão administrativa", 403);
        }

        if (rest === "" && method === "GET") return json({ dashboard });
        if (rest === "" && (method === "PATCH" || method === "POST")) {
          const b = await bodyJson(req);
          const win = b?.attribution_window_days !== undefined ? Number(b.attribution_window_days) : null;
          if (win !== null && (!Number.isInteger(win) || win < 1 || win > 180)) {
            return err("janela de atribuição deve ser entre 1 e 180 dias");
          }
          const taxBps = b?.tax_rate_bps !== undefined ? Number(b.tax_rate_bps) : null;
          if (taxBps !== null && (!Number.isInteger(taxBps) || taxBps < 0 || taxBps > 10000)) {
            return err("taxa de imposto inválida");
          }
          const customCost = b?.custom_cost_cents !== undefined ? Number(b.custom_cost_cents) : null;
          if (customCost !== null && (!Number.isInteger(customCost) || customCost < 0)) {
            return err("custo customizado inválido");
          }
          const retention = b?.retention_days !== undefined ? Number(b.retention_days) : null;
          if (retention !== null && (!Number.isInteger(retention) || retention < 7 || retention > 3650)) {
            return err("retenção deve ser entre 7 e 3650 dias");
          }
          const updated = await repo.updateDashboardSettings(dashboardId, {
            name: clean(b?.name, 128),
            currency: b?.currency ? clean(b.currency, 3)?.toUpperCase() : null,
            timezone: clean(b?.timezone, 64),
            attributionWindowDays: win,
            taxRateBps: taxBps,
            customCostCents: customCost,
            retentionDays: retention,
          });
          await repo.audit(dashboard.account_id, user.id, "dashboard.updated", { dashboardId });
          return json({ dashboard: updated });
        }

        // ---------- integrações CAPI + origens ----------
        if (rest === "/integrations" && method === "GET") {
          const [setting, adAccounts, metaConn] = await Promise.all([
            repo.db.get(
              "SELECT origins_json,pixel_id,capi_enabled,test_event_code,CASE WHEN capi_token IS NULL THEN 0 ELSE 1 END AS has_capi_token FROM integration_settings WHERE dashboard_id = ?",
              [dashboardId]),
            repo.listAdAccounts(dashboardId),
            repo.getMetaConnection(dashboardId),
          ]);
          return json({
            settings: setting ? { ...setting, origins: JSON.parse(setting.origins_json) } : { origins: [], capi_enabled: 0 },
            ad_accounts: adAccounts,
            meta_oauth: {
              server_configured: Boolean(env.META_APP_ID && env.META_APP_SECRET),
              connected: Boolean(metaConn),
              meta_user_name: metaConn?.meta_user_name ?? null,
              auth_mode: metaConn?.auth_mode ?? null,
              token_expires_at: metaConn?.token_expires_at ?? null,
              discovered_accounts: metaConn ? JSON.parse(metaConn.discovered_accounts_json || "[]") : [],
            },
          });
        }

        if (rest === "/integrations" && method === "POST") {
          const b = await bodyJson(req);
          if (!Array.isArray(b?.origins) || b.origins.length > 20) return err("informe até 20 origens");
          const origins: string[] = [];
          for (const origin of b.origins) {
            try {
              const u = new URL(origin);
              if (!["http:", "https:"].includes(u.protocol) || u.origin !== origin || u.username || u.password) {
                return err("origem inválida");
              }
              origins.push(u.origin);
            } catch {
              return err("origem inválida");
            }
          }
          if (b.pixel_id && !/^\d+$/.test(b.pixel_id)) return err("pixel_id inválido");
          const old = await repo.db.get("SELECT * FROM integration_settings WHERE dashboard_id = ?", [dashboardId]);
          if (b.capi_token && !env.APP_SECRET) return err("APP_SECRET não configurado", 503);
          const token = b.clear_capi_token
            ? null
            : (b.capi_token ? await encryptSecret(String(b.capi_token), env.APP_SECRET!) : old?.capi_token ?? null);
          if (b.capi_enabled && (!token || !b.pixel_id)) return err("pixel e token obrigatórios para CAPI");
          await repo.db.run(
            `INSERT INTO integration_settings (dashboard_id,origins_json,pixel_id,capi_token,capi_enabled,test_event_code,updated_at)
             VALUES (?,?,?,?,?,?,?)
             ON CONFLICT(dashboard_id) DO UPDATE SET
               origins_json=excluded.origins_json,
               pixel_id=excluded.pixel_id,
               capi_token=excluded.capi_token,
               capi_enabled=excluded.capi_enabled,
               test_event_code=excluded.test_event_code,
               updated_at=excluded.updated_at`,
            [dashboardId, JSON.stringify(origins), b.pixel_id || null, token, b.capi_enabled ? 1 : 0, clean(b.test_event_code, 128), nowIso()]);
          await repo.audit(dashboard.account_id, user.id, "integrations.updated", { dashboardId });
          return json({ ok: true });
        }

        // ---------- Meta OAuth & Seleção de Contas ----------
        if (rest === "/meta/oauth/start" && (method === "POST" || method === "GET")) {
          if (!admin) return err("sem permissão administrativa", 403);
          if (!env.META_APP_ID || !env.META_APP_SECRET) {
            return err(
              "META_APP_ID e META_APP_SECRET não estão configurados no ambiente. Configure o App da Meta ou use a descoberta com Token de Usuário do Sistema.",
              422);
          }
          const redirectUri = env.META_REDIRECT_URI ?? `${url.origin}/api/meta/oauth/callback`;
          const state = await repo.createMetaOAuthState(dashboardId, user.id, redirectUri);
          const authorizeUrl = MetaClient.buildOAuthUrl({
            appId: env.META_APP_ID,
            redirectUri,
            state,
            apiVersion: env.META_API_VERSION,
          });
          return json({ authorize_url: authorizeUrl, redirect_uri: redirectUri });
        }

        if (rest === "/meta/discover-token" && method === "POST") {
          const b = await bodyJson(req);
          const rawToken = clean(b?.access_token, 2048);
          if (!rawToken) return err("access_token obrigatório");
          if (!env.APP_SECRET) return err("APP_SECRET não configurado no servidor", 503);
          try {
            const client = new MetaClient({
              accessToken: rawToken,
              apiVersion: env.META_API_VERSION,
              fetchImpl: env.META_FETCH,
            });
            const [me, discovered] = await Promise.all([
              client.getMe().catch(() => ({ id: "", name: "System User" })),
              client.listAdAccounts(),
            ]);
            const encrypted = await encryptSecret(rawToken, env.APP_SECRET);
            await repo.saveMetaConnection(dashboardId, {
              metaUserId: me.id || null,
              metaUserName: me.name || null,
              authMode: "system_token",
              accessTokenEncrypted: encrypted,
              tokenExpiresAt: null,
              scopes: "ads_read",
              discoveredAccounts: discovered,
            });
            await repo.audit(dashboard.account_id, user.id, "meta.token_discovered", {
              dashboardId, discoveredCount: discovered.length,
            });
            return json({ ok: true, meta_user: me, discovered_accounts: discovered });
          } catch {
            return err("falha ao consultar contas na Meta API; verifique o token e a permissão ads_read", 422);
          }
        }

        if (rest === "/meta/select-accounts" && method === "POST") {
          const b = await bodyJson(req);
          const selectedIds: string[] = Array.isArray(b?.account_ids) ? b.account_ids.map(String) : [];
          if (!selectedIds.length) return err("selecione pelo menos uma conta de anúncios");
          const conn = await repo.getMetaConnection(dashboardId);
          if (!conn?.access_token_encrypted) return err("conecte a Meta via OAuth ou token primeiro", 422);
          const discovered: any[] = JSON.parse(conn.discovered_accounts_json || "[]");
          const byExtId = new Map(discovered.map((a) => [String(a.externalId), a]));
          const linked: any[] = [];
          for (const rawId of selectedIds) {
            const normId = rawId.startsWith("act_") ? rawId : `act_${rawId}`;
            const found = byExtId.get(normId) ?? byExtId.get(rawId);
            if (!found) return err(`conta ${rawId} não pertence à conexão autenticada`, 400);
            const acc = await repo.upsertAdAccount(
              dashboardId, "meta", found.externalId, found.name, found.currency, conn.access_token_encrypted);
            const { access_token_encrypted, ...safe } = acc;
            linked.push({ ...safe, has_token: Boolean(access_token_encrypted) });
          }
          await repo.audit(dashboard.account_id, user.id, "meta.accounts_selected", {
            dashboardId, count: linked.length,
          });
          return json({ ok: true, ad_accounts: linked });
        }

        if (rest === "/meta/connection" && method === "DELETE") {
          await repo.deleteMetaConnection(dashboardId);
          await repo.audit(dashboard.account_id, user.id, "meta.connection_removed", { dashboardId });
          return json({ ok: true });
        }

        // ---------- webhooks configuráveis por gateway ----------
        if (rest === "/webhooks" && method === "GET") {
          return json({
            gateways: SUPPORTED_GATEWAYS,
            endpoints: await repo.listWebhookEndpoints(dashboardId),
            logs: await repo.listWebhookLogs(dashboardId, 30),
          });
        }
        if (rest === "/webhooks" && method === "POST") {
          const b = await bodyJson(req);
          const gw = clean(b?.gateway, 32)?.toLowerCase();
          if (!gw || !gatewaySpecById(gw)) return err("gateway inválido");
          if (b?.secret && !env.APP_SECRET) return err("APP_SECRET não configurado no servidor", 503);
          const spec = gatewaySpecById(gw)!;
          const secretEnc = b?.secret ? await encryptSecret(String(b.secret), env.APP_SECRET!) : null;
          await repo.upsertWebhookEndpoint(
            dashboardId,
            gw,
            clean(b?.name, 128) ?? spec.name,
            secretEnc,
            b?.active !== false,
            b?.clear_secret === true,
          );
          await repo.audit(dashboard.account_id, user.id, "webhook_endpoint.updated", { dashboardId, gateway: gw });
          return json({ ok: true, endpoints: await repo.listWebhookEndpoints(dashboardId) });
        }

        // ---------- entregas CAPI, filas e reprocessamento ----------
        if (rest === "/deliveries" && method === "GET") {
          return json({
            deliveries: await repo.db.all(
              "SELECT id,kind,resource_id,status,attempts,next_at,last_error,created_at,updated_at FROM jobs WHERE dashboard_id = ? ORDER BY created_at DESC LIMIT 100",
              [dashboardId]),
            sync: await repo.db.all(
              "SELECT s.*, a.name AS account_name, a.external_id FROM meta_sync_state s JOIN ad_accounts a ON a.id=s.ad_account_id WHERE a.dashboard_id=?",
              [dashboardId]),
          });
        }
        if (rest === "/deliveries/retry-all" && method === "POST") {
          if (!admin) return err("sem permissão", 403);
          const now = nowIso();
          const changed = await repo.db.run(
            "UPDATE jobs SET status='pending',attempts=0,next_at=?,updated_at=? WHERE dashboard_id=? AND status='dead'",
            [now, now, dashboardId]);
          await repo.audit(dashboard.account_id, user.id, "delivery.retry_all", { count: changed.changes });
          if (changed.changes && env.EVENTS_QUEUE) await env.EVENTS_QUEUE.send({ type: "drain" });
          return json({ ok: true, requeued: changed.changes });
        }
        const retry = rest.match(/^\/deliveries\/([^/]+)\/retry$/);
        if (retry && method === "POST") {
          if (!admin) return err("sem permissão", 403);
          const changed = await repo.db.run(
            "UPDATE jobs SET status='pending',attempts=0,next_at=?,updated_at=? WHERE id=? AND dashboard_id=? AND status='dead'",
            [nowIso(), nowIso(), retry[1], dashboardId]);
          if (!changed.changes) return err("entrega não encontrada ou não está em falha terminal", 404);
          await repo.audit(dashboard.account_id, user.id, "delivery.retry", { id: retry[1] });
          if (env.EVENTS_QUEUE) await env.EVENTS_QUEUE.send({ type: "drain" });
          return json({ ok: true });
        }

        // ---------- resumo, métricas, filtros e gráficos ----------
        if (rest === "/summary" && method === "GET") {
          const f = parseFilters(url);
          const [orders, spend, breakdown, daily] = await Promise.all([
            repo.orderAggregate(dashboardId, f.fromIso, f.toIso, f),
            repo.spendAggregate(dashboardId, f.from, f.to, f),
            repo.breakdown(dashboardId, f.fromIso, f.toIso, f.from, f.to, f),
            repo.dailySeries(dashboardId, f.fromIso, f.toIso, f.from, f.to, f),
          ]);
          const taxBps = Number(dashboard.tax_rate_bps ?? 0);
          const taxesCents = taxBps > 0 ? Math.round((orders.netCents * taxBps) / 10_000) : 0;
          const customCostsCents = Number(dashboard.custom_cost_cents ?? 0);
          return json({
            period: { from: f.from, to: f.to },
            filters: {
              platform: f.platform, campaign: f.campaign, ad: f.ad, status: f.status, model: f.model,
            },
            ...summarize(orders, spend, customCostsCents, taxesCents),
            breakdown,
            daily,
          });
        }

        // ---------- pedidos e inspetor de atribuição ----------
        if (rest === "/orders" && method === "GET") {
          const hasDateFilter = url.searchParams.has("from") || url.searchParams.has("to");
          const f = parseFilters(url);
          const orderFilters = hasDateFilter ? f : { ...f, fromIso: undefined, toIso: undefined };
          const limit = Math.min(500, Math.max(1, Number(url.searchParams.get("limit") ?? 100)));
          return json({ orders: await repo.listOrders(dashboardId, limit, orderFilters) });
        }
        const orderDetailMatch = rest.match(/^\/orders\/([^/]+)$/);
        if (orderDetailMatch && method === "GET") {
          const detail = await repo.getOrderDetail(dashboardId, orderDetailMatch[1]);
          if (!detail) return err("pedido não encontrado", 404);
          return json(detail);
        }

        // ---------- eventos ----------
        if (rest === "/events" && method === "GET") {
          const limit = Math.min(500, Math.max(1, Number(url.searchParams.get("limit") ?? 100)));
          const eventName = clean(url.searchParams.get("event_name"), 64);
          return json({ events: await repo.listEvents(dashboardId, limit, eventName) });
        }

        // ---------- diagnóstico completo ----------
        if (rest === "/diagnostics" && method === "GET") {
          return json(await repo.getDiagnostics(
            dashboardId, Boolean(env.META_APP_ID && env.META_APP_SECRET)));
        }

        // ---------- exportação de relatórios (CSV / JSON) ----------
        if (rest === "/export/orders.csv" && method === "GET") {
          const hasDateFilter = url.searchParams.has("from") || url.searchParams.has("to");
          const f = parseFilters(url);
          const orderFilters = hasDateFilter ? f : { ...f, fromIso: undefined, toIso: undefined };
          const rows = await repo.listOrders(dashboardId, 5000, orderFilters);
          return toCsvResponse(
            `orders-${f.from}-${f.to}.csv`,
            [
              "external_order_id", "platform", "status", "payment_method", "currency",
              "gross_cents", "gateway_fee_cents", "net_cents", "product_cost_cents",
              "traffic_source", "campaign_name", "campaign_external_id", "adset_name",
              "ad_name", "attribution_source", "unattributed_reason", "capi_status",
              "customer_email_masked", "created_at", "approved_at",
            ],
            rows.map((o: any) => [
              o.external_order_id, o.platform, o.status, o.payment_method, o.currency,
              o.gross_cents, o.gateway_fee_cents, o.net_cents, o.product_cost_cents,
              o.traffic_source, o.campaign_name, o.campaign_external_id, o.adset_name,
              o.ad_name, o.attribution_source, o.unattributed_reason, o.capi_status,
              o.customer_email_masked, o.created_at, o.approved_at,
            ]),
          );
        }

        if (rest === "/export/campaigns.csv" && method === "GET") {
          const f = parseFilters(url);
          const rows = await repo.breakdown(dashboardId, f.fromIso, f.toIso, f.from, f.to, f);
          return toCsvResponse(
            `campaigns-${f.from}-${f.to}.csv`,
            [
              "platform", "campaign_name", "campaign_external_id", "adset_name", "adset_external_id",
              "ad_name", "ad_external_id", "spend_cents", "impressions", "clicks", "ctr", "cpc_cents",
              "approved_count", "pending_count", "refunded_count", "gross_cents", "net_cents",
              "roas_gross", "roas_net", "cpa_cents", "roi", "profit_cents",
            ],
            rows.map((r: any) => [
              r.platform, r.campaign_name, r.campaign_external_id, r.adset_name, r.adset_external_id,
              r.ad_name, r.ad_external_id, r.spend_cents, r.impressions, r.clicks, r.ctr, r.cpc_cents,
              r.approved_count, r.pending_count, r.refunded_count, r.gross_cents, r.net_cents,
              r.roas_gross, r.roas_net, r.cpa_cents, r.roi, r.profit_cents,
            ]),
          );
        }

        if (rest === "/export/full.json" && method === "GET") {
          if (!admin) return err("sem permissão administrativa", 403);
          const f = parseFilters(url);
          const [orders, events, breakdown, adAccounts] = await Promise.all([
            repo.listOrders(dashboardId, 5000),
            repo.listEvents(dashboardId, 5000),
            repo.breakdown(dashboardId, f.fromIso, f.toIso, f.from, f.to),
            repo.listAdAccounts(dashboardId),
          ]);
          await repo.audit(dashboard.account_id, user.id, "dashboard.exported", { dashboardId });
          return json({
            exported_at: nowIso(),
            dashboard,
            ad_accounts: adAccounts,
            orders,
            events,
            campaigns_period: { from: f.from, to: f.to, breakdown },
          });
        }

        // ---------- tokens de API (criação e revogação) ----------
        if (rest === "/api-tokens" && method === "GET") {
          return json({ tokens: await repo.listApiTokens(dashboardId) });
        }
        if (rest === "/api-tokens" && method === "POST") {
          const b = await bodyJson(req);
          const token = await repo.createApiToken(dashboardId, clean(b?.name, 128) ?? "Webhook de vendas");
          await repo.audit(dashboard.account_id, user.id, "api_token.created", { dashboardId });
          return json({ token, note: "Guarde agora: o token não será mostrado de novo." }, 201);
        }
        const revokeTokenMatch = rest.match(/^\/api-tokens\/([^/]+)\/revoke$/);
        if (revokeTokenMatch && method === "POST") {
          const ok = await repo.revokeApiToken(dashboardId, revokeTokenMatch[1]);
          if (!ok) return err("token não encontrado ou já revogado", 404);
          await repo.audit(dashboard.account_id, user.id, "api_token.revoked", { dashboardId, tokenId: revokeTokenMatch[1] });
          return json({ ok: true });
        }

        // ---------- equipe / permissões ----------
        if (rest === "/members" && method === "GET") {
          return json({ members: await repo.listAccountMembers(dashboard.account_id) });
        }
        if (rest === "/members" && method === "POST") {
          if (!admin) return err("sem permissão", 403);
          const b = await bodyJson(req);
          const role = ["admin", "member", "viewer"].includes(b?.role) ? b.role : "member";
          const ok = await repo.addMemberByEmail(dashboard.account_id, String(b?.email ?? ""), role);
          if (!ok) return err("usuário não encontrado; peça para ele se cadastrar primeiro", 404);
          await repo.audit(dashboard.account_id, user.id, "member.upserted", { role });
          return json({ ok: true, members: await repo.listAccountMembers(dashboard.account_id) });
        }
        const removeMemberMatch = rest.match(/^\/members\/([^/]+)$/);
        if (removeMemberMatch && method === "DELETE") {
          const ok = await repo.removeAccountMember(dashboard.account_id, removeMemberMatch[1]);
          if (!ok) return err("membro não encontrado ou proprietário não pode ser removido", 400);
          await repo.audit(dashboard.account_id, user.id, "member.removed", { targetUserId: removeMemberMatch[1] });
          return json({ ok: true, members: await repo.listAccountMembers(dashboard.account_id) });
        }

        // ---------- contas de anúncio & gasto manual / sync Meta ----------
        if (rest === "/ad-accounts" && method === "GET") {
          return json({ ad_accounts: await repo.listAdAccounts(dashboardId) });
        }
        if (rest === "/ad-accounts" && method === "POST") {
          const b = await bodyJson(req);
          const platform = clean(b?.platform, 32) ?? "meta";
          const externalId = clean(b?.external_id, 64);
          if (!externalId) return err("external_id é obrigatório");
          if (!["meta", "google", "tiktok", "kwai", "taboola"].includes(platform)) return err("plataforma inválida");
          if (platform === "meta" && !/^(act_)?\d+$/.test(externalId)) return err("ID Meta inválido");
          let encrypted: string | null = null;
          if (b?.access_token) {
            if (!env.APP_SECRET) return err("APP_SECRET não configurado no servidor; token não foi salvo", 500);
            encrypted = await encryptSecret(String(b.access_token), env.APP_SECRET);
          }
          const account = await repo.upsertAdAccount(
            dashboardId, platform, externalId, clean(b?.name, 128), clean(b?.currency, 3), encrypted);
          const { access_token_encrypted, ...safe } = account;
          await repo.audit(dashboard.account_id, user.id, "ad_account.upserted", { dashboardId, platform, externalId });
          return json({ ad_account: { ...safe, has_token: !!access_token_encrypted } }, 201);
        }
        const delAdAccMatch = rest.match(/^\/ad-accounts\/([^/]+)$/);
        if (delAdAccMatch && method === "DELETE") {
          const ok = await repo.deleteAdAccount(dashboardId, delAdAccMatch[1]);
          if (!ok) return err("conta de anúncio não encontrada", 404);
          await repo.audit(dashboard.account_id, user.id, "ad_account.deleted", { dashboardId, id: delAdAccMatch[1] });
          return json({ ok: true });
        }

        if (rest === "/spend" && method === "POST") {
          const b = await bodyJson(req);
          const rows: any[] = Array.isArray(b?.rows) ? b.rows : [b];
          let saved = 0;
          for (const r of rows) {
            if (!r?.date || !/^\d{4}-\d{2}-\d{2}$/.test(String(r.date)) || !Number.isFinite(Number(r?.spend_cents))) continue;
            if (r.ad_account_id && !(await repo.adAccountById(dashboardId, r.ad_account_id))) {
              return err("conta de anúncio não encontrada", 404);
            }
            await repo.upsertSpend(dashboardId, {
              platform: clean(r.platform, 32) ?? "meta",
              date: String(r.date),
              adAccountId: clean(r.ad_account_id, 64),
              campaignExternalId: clean(r.campaign_external_id, 64),
              campaignName: clean(r.campaign_name, 256),
              adsetExternalId: clean(r.adset_external_id, 64),
              adsetName: clean(r.adset_name, 256),
              adExternalId: clean(r.ad_external_id, 64),
              adName: clean(r.ad_name, 256),
              spendCents: Math.max(0, Math.round(Number(r.spend_cents))),
              impressions: Math.max(0, Math.round(Number(r.impressions ?? 0))),
              clicks: Math.max(0, Math.round(Number(r.clicks ?? 0))),
              pageViews: Math.max(0, Math.round(Number(r.page_views ?? 0))),
              initiateCheckouts: Math.max(0, Math.round(Number(r.initiate_checkouts ?? 0))),
              leads: Math.max(0, Math.round(Number(r.leads ?? 0))),
              source: "manual",
            });
            saved++;
          }
          return json({ ok: true, saved });
        }

        const metaSync = rest.match(/^\/ad-accounts\/([^/]+)\/meta-sync$/);
        if (metaSync && method === "POST") {
          if (!admin) return err("sem permissão administrativa", 403);
          const account = await repo.adAccountById(dashboardId, metaSync[1]);
          if (!account) return err("conta de anúncio não encontrada", 404);
          if (account.platform !== "meta") return err("sync disponível apenas para Meta nesta versão", 422);
          if (!account.access_token_encrypted || !env.APP_SECRET) {
            return err("token Meta não configurado para esta conta; nada foi sincronizado", 422);
          }
          await scheduleSync(repo, account);
          if (env.EVENTS_QUEUE) await env.EVENTS_QUEUE.send({ type: "drain" });
          else await processJobs(repo, env, 1);
          return json({ ok: true, queued: true });
        }

        // ---------- privacidade e LGPD (exportação e anonimização/exclusão por titular) ----------
        if (rest === "/privacy/export" && method === "POST") {
          const b = await bodyJson(req);
          const emailHash = await hashPii(b?.email);
          const phoneHash = await hashPhone(b?.phone);
          const visitorId = clean(b?.visitor_id, 128);
          if (!emailHash && !phoneHash && !visitorId) {
            return err("informe e-mail, telefone ou visitor_id do titular");
          }
          const data = await repo.exportSubjectData(dashboardId, { emailHash, phoneHash, visitorId });
          await repo.audit(dashboard.account_id, user.id, "privacy.subject_exported", { dashboardId });
          return json(data);
        }

        if (rest === "/privacy/erase" && method === "POST") {
          const b = await bodyJson(req);
          const emailHash = await hashPii(b?.email);
          const phoneHash = await hashPhone(b?.phone);
          const visitorId = clean(b?.visitor_id, 128);
          if (!emailHash && !phoneHash && !visitorId) {
            return err("informe e-mail, telefone ou visitor_id do titular");
          }
          const result = await repo.eraseSubjectData(dashboardId, { emailHash, phoneHash, visitorId });
          await repo.audit(dashboard.account_id, user.id, "privacy.subject_erased", { dashboardId, ...result });
          return json({ ok: true, ...result });
        }

        if (rest === "/usage" && method === "GET") {
          const usage = await repo.usageToday(dashboardId);
          return json({
            date: todayUtc(),
            usage,
            free_limits_reference: limits,
            note: "Contadores internos estimados do dashboard; o consumo real da conta Cloudflare deve ser conferido no painel da Cloudflare.",
          });
        }

        return err("rota não encontrada", 404);
      }

      return err("rota não encontrada", 404);
    } catch (e: any) {
      if(e?.message==="report_budget_exceeded")return err("relatório excede orçamento; reduza o período ou use último clique",422);
      console.error("request failed", { path, name: e?.name });
      return err("erro interno do servidor", 500);
    }
  };

  return async (req: Request): Promise<Response> => {
    const reqUrl = new URL(req.url);
    if (req.body && !["GET","HEAD"].includes(req.method)) {
      const max = reqUrl.pathname === "/api/collect" ? 65536 : 262144;
      const reader=req.body.getReader();const chunks:Uint8Array[]=[];let length=0;
      while (true) {const part=await reader.read();if(part.done)break;length+=part.value.length;
        if(length>max){await reader.cancel();return withSecurityHeaders(err("payload excede limite",413),reqUrl.protocol==="https:");}chunks.push(part.value);}
      const buffer=new Uint8Array(length);let offset=0;for(const chunk of chunks){buffer.set(chunk,offset);offset+=chunk.length;}
      req=new Request(req.url,{method:req.method,headers:req.headers,body:buffer});
    }
    const isHttps = reqUrl.protocol === "https:";
    const isCollect = reqUrl.pathname.replace(/\/+$/, "") === "/api/collect";
    const origin = req.headers.get("origin");
    if (!isCollect) {
      return withSecurityHeaders(await handle(req), isHttps);
    }

    const baseCors: Record<string, string> = {
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Access-Control-Max-Age": "600",
      "Vary": "Origin",
    };

    if (req.method === "OPTIONS") {
      const qKey = reqUrl.searchParams.get("k");
      if (qKey && origin) {
        const dash = await repo.dashboardByPublicKey(qKey);
        if (dash) {
          const cfg = await repo.db.get("SELECT origins_json FROM integration_settings WHERE dashboard_id=?", [dash.id]);
          const allowed: string[] = cfg ? JSON.parse(cfg.origins_json) : [];
          if (!allowed.includes(origin)) {
            return withSecurityHeaders(new Response(null, { status: 403, headers: baseCors }), isHttps);
          }
        }
      }
      const preHeaders = origin ? { ...baseCors, "Access-Control-Allow-Origin": origin } : baseCors;
      return withSecurityHeaders(new Response(null, { status: 204, headers: preHeaders }), isHttps);
    }

    if (req.method !== "POST") {
      return withSecurityHeaders(new Response(null, { status: 405, headers: baseCors }), isHttps);
    }
    if (Number(req.headers.get("content-length") ?? 0) > 65536) {
      return withSecurityHeaders(new Response(null, { status: 413, headers: baseCors }), isHttps);
    }
    const text = await req.text();
    if (new TextEncoder().encode(text).length > 65536) {
      return withSecurityHeaders(new Response(null, { status: 413, headers: baseCors }), isHttps);
    }
    let data: any;
    try { data = JSON.parse(text); } catch {
      return withSecurityHeaders(
        new Response(JSON.stringify({ error: "JSON inválido" }), { status: 400, headers: baseCors }),
        isHttps,
      );
    }
    const dashboard = data?.public_key ? await repo.dashboardByPublicKey(String(data.public_key)) : null;
    if (dashboard && origin) {
      const config = await repo.db.get("SELECT origins_json FROM integration_settings WHERE dashboard_id=?", [dashboard.id]);
      const allowed: string[] = config ? JSON.parse(config.origins_json) : [];
      if (!allowed.includes(origin)) {
        return withSecurityHeaders(
          new Response(JSON.stringify({ error: "origem não autorizada" }), { status: 403, headers: baseCors }),
          isHttps,
        );
      }
    }
    const response = await handle(new Request(req.url, { method: "POST", headers: req.headers, body: text }));
    Object.entries(baseCors).forEach(([k, v]) => response.headers.set(k, v));
    if (dashboard && origin) response.headers.set("Access-Control-Allow-Origin", origin);
    return withSecurityHeaders(response, isHttps);
  };
}
