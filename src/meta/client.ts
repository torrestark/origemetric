// Cliente oficial Meta (OAuth 2.0, Descoberta de Contas, Marketing API e Conversions API).
// Código real de HTTP com tratamento de erro, paginação segura e rate limit.
// Testes automatizados locais usam transporte injetado (fetchImpl) — validação contra
// servidores externos da Meta exige credenciais reais autorizadas (ver STATUS_REPORT.md).
import { hashPhone, hashPii } from "../core/crypto.ts";

export interface MetaClientOptions {
  accessToken: string;
  apiVersion?: string; // ex.: "v25.0"
  fetchImpl?: typeof fetch;
}

export interface DiscoveredMetaAdAccount {
  id: string;
  externalId: string;
  name: string;
  currency: string;
  accountStatus: number;
  timezone: string;
  businessName: string | null;
}

export class MetaApiError extends Error {
  status: number; code: number | null; subcode: number | null;
  constructor(message: string, status: number, code: number | null, subcode: number | null) {
    super(message);
    this.status = status; this.code = code; this.subcode = subcode;
  }
}

function extractUsagePercentages(usageObj: Record<string, unknown>): number[] {
  const nums: number[] = [];
  const collect = (v: any) => {
    if (!v || typeof v !== "object") return;
    if (Array.isArray(v)) { v.forEach(collect); return; }
    for (const k of ["call_count", "total_cputime", "total_time", "acc_id_util_pct"]) {
      if (typeof v[k] === "number" && Number.isFinite(v[k])) nums.push(v[k]);
    }
    for (const child of Object.values(v)) {
      if (child && typeof child === "object") collect(child);
    }
  };
  collect(usageObj);
  return nums;
}

export class MetaClient {
  usage: Record<string, unknown> = {};
  private base: string;
  private version: string;
  private fetchImpl: typeof fetch;
  private opts: MetaClientOptions;

  constructor(opts: MetaClientOptions) {
    if (opts.apiVersion && !/^v\d+\.0$/.test(opts.apiVersion)) throw new Error("invalid API version");
    this.opts = opts;
    this.version = opts.apiVersion ?? "v25.0";
    this.base = `https://graph.facebook.com/${this.version}`;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  /** Gera URL oficial de autorização OAuth 2.0 da Meta com state anti-CSRF. */
  static buildOAuthUrl(opts: {
    appId: string;
    redirectUri: string;
    state: string;
    apiVersion?: string;
    scopes?: string[];
  }): string {
    const version = opts.apiVersion ?? "v25.0";
    if (!/^v\d+\.0$/.test(version)) throw new Error("invalid API version");
    const scopes = (opts.scopes ?? ["ads_read", "business_management"]).join(",");
    const params = new URLSearchParams({
      client_id: opts.appId,
      redirect_uri: opts.redirectUri,
      state: opts.state,
      response_type: "code",
      scope: scopes,
    });
    return `https://www.facebook.com/${version}/dialog/oauth?${params.toString()}`;
  }

  /** Troca o authorization code por token e estende para token de longa duração (60 dias). */
  static async exchangeCodeForToken(opts: {
    appId: string;
    appSecret: string;
    redirectUri: string;
    code: string;
    apiVersion?: string;
    fetchImpl?: typeof fetch;
  }): Promise<{ accessToken: string; expiresInSeconds: number | null }> {
    const version = opts.apiVersion ?? "v25.0";
    if (!/^v\d+\.0$/.test(version)) throw new Error("invalid API version");
    const fetchFn = opts.fetchImpl ?? fetch;
    const base = `https://graph.facebook.com/${version}`;

    const shortBody = new URLSearchParams({
      client_id: opts.appId,
      client_secret: opts.appSecret,
      redirect_uri: opts.redirectUri,
      code: opts.code,
    });
    const shortRes = await fetchFn(`${base}/oauth/access_token`, {
      method: "POST",
      signal: AbortSignal.timeout(30000),
      redirect: "error",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: shortBody.toString(),
    });
    const shortJson: any = await shortRes.json().catch(() => ({}));
    if (!shortRes.ok || !shortJson?.access_token) {
      const err = shortJson?.error ?? {};
      throw new MetaApiError("oauth_code_exchange_failed", shortRes.status, err.code ?? null, err.error_subcode ?? null);
    }

    // Troca por token long-lived (fb_exchange_token); se o endpoint recusar extensão, mantém o token obtido.
    const longBody = new URLSearchParams({
      grant_type: "fb_exchange_token",
      client_id: opts.appId,
      client_secret: opts.appSecret,
      fb_exchange_token: String(shortJson.access_token),
    });
    const longRes = await fetchFn(`${base}/oauth/access_token`, {
      method: "POST",
      signal: AbortSignal.timeout(30000),
      redirect: "error",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: longBody.toString(),
    });
    const longJson: any = await longRes.json().catch(() => ({}));
    if (longRes.ok && longJson?.access_token) {
      return {
        accessToken: String(longJson.access_token),
        expiresInSeconds: Number.isFinite(Number(longJson.expires_in)) ? Number(longJson.expires_in) : null,
      };
    }
    return {
      accessToken: String(shortJson.access_token),
      expiresInSeconds: Number.isFinite(Number(shortJson.expires_in)) ? Number(shortJson.expires_in) : null,
    };
  }

  private async request(path: string, init: RequestInit = {}): Promise<any> {
    const res = await this.fetchImpl(`${this.base}${path}`, {
      signal: AbortSignal.timeout(30000),
      redirect: "error",
      ...init,
      headers: {
        Authorization: `Bearer ${this.opts.accessToken}`,
        "Content-Type": "application/json",
        ...(init.headers ?? {}),
      },
    });
    for (const key of ["x-app-usage", "x-ad-account-usage", "x-business-use-case-usage"]) {
      const value = res.headers.get(key);
      if (value) { try { this.usage[key] = JSON.parse(value); } catch {} }
    }
    const body: any = await res.json().catch(() => ({}));
    if (!res.ok || body?.error) {
      const err = body?.error ?? {};
      throw new MetaApiError(
        err.message ?? `Meta API HTTP ${res.status}`, res.status, err.code ?? null, err.error_subcode ?? null);
    }
    const usageValues = extractUsagePercentages(this.usage);
    if (path.includes("/insights") && usageValues.some((v) => v >= 90)) {
      throw new MetaApiError("usage budget reached", 429, 613, null);
    }
    return body;
  }

  private normalizeNextPageUrl(nextUrl: string | null): string | null {
    if (!nextUrl) return null;
    if (!nextUrl.startsWith("http")) return nextUrl;
    const next = new URL(nextUrl);
    const basePath = new URL(this.base).pathname;
    if (next.origin !== "https://graph.facebook.com" || !next.pathname.startsWith(basePath + "/")) {
      throw new Error("invalid Meta pagination URL");
    }
    next.searchParams.delete("access_token");
    return next.pathname.slice(basePath.length) + next.search;
  }

  /** Identifica o perfil/usuário de sistema dono do token Meta. */
  async getMe(): Promise<{ id: string; name: string }> {
    const body = await this.request("/me?fields=id,name");
    return { id: String(body.id ?? ""), name: String(body.name ?? "Meta User") };
  }

  /** Lista as contas de anúncio acessíveis ao token OAuth / System User para seleção na interface. */
  async listAdAccounts(): Promise<DiscoveredMetaAdAccount[]> {
    const params = new URLSearchParams({
      fields: "id,account_id,name,currency,account_status,timezone_name,business",
      limit: "100",
    });
    let url: string | null = `/me/adaccounts?${params.toString()}`;
    const out: DiscoveredMetaAdAccount[] = [];
    let pages = 0;
    while (url && pages < 10) {
      const body: any = await this.request(url);
      for (const row of body.data ?? []) {
        const rawId = String(row.id ?? row.account_id ?? "");
        if (!rawId) continue;
        const externalId = rawId.startsWith("act_") ? rawId : `act_${rawId}`;
        out.push({
          id: externalId,
          externalId,
          name: String(row.name ?? externalId),
          currency: String(row.currency ?? "BRL").toUpperCase(),
          accountStatus: Number(row.account_status ?? 1),
          timezone: String(row.timezone_name ?? "America/Sao_Paulo"),
          businessName: row.business?.name ? String(row.business.name) : null,
        });
      }
      url = this.normalizeNextPageUrl(body.paging?.next ?? null);
      pages++;
    }
    if (url) throw new Error("Meta discovery pagination budget exceeded");
    return out;
  }

  /** Insights por anúncio (gasto, impressões, cliques) num período. Pagina até o fim. */
  async adInsights(adAccountExternalId: string, since: string, until: string): Promise<any[]> {
    const actId = adAccountExternalId.startsWith("act_") ? adAccountExternalId : `act_${adAccountExternalId}`;
    const fields = [
      "campaign_id", "campaign_name", "adset_id", "adset_name", "ad_id", "ad_name",
      "spend", "impressions", "clicks", "actions", "date_start",
    ].join(",");
    const params = new URLSearchParams({
      level: "ad", fields, time_increment: "1",
      time_range: JSON.stringify({ since, until }), limit: "500",
    });
    let url: string | null = `/${actId}/insights?${params.toString()}`;
    const rows: any[] = [];
    let pages = 0;
    while (url && pages < 50) {
      url = this.normalizeNextPageUrl(url);
      if (!url) break;
      const body: any = await this.request(url);
      rows.push(...(body.data ?? []));
      url = body.paging?.next ?? null;
      pages++;
    }
    if (url) throw new Error("Meta pagination budget exceeded; sync incomplete");
    return rows;
  }

  /** Converte uma linha de insights para o formato de spend_daily (centavos). */
  static insightToSpend(row: any) {
    const action = (type: string) =>
      Number((row.actions ?? []).find((a: any) => a.action_type === type)?.value ?? 0);
    return {
      platform: "meta",
      date: String(row.date_start),
      campaignExternalId: row.campaign_id ?? null, campaignName: row.campaign_name ?? null,
      adsetExternalId: row.adset_id ?? null, adsetName: row.adset_name ?? null,
      adExternalId: row.ad_id ?? null, adName: row.ad_name ?? null,
      spendCents: Math.round(Number(row.spend ?? 0) * 100),
      impressions: Number(row.impressions ?? 0), clicks: Number(row.clicks ?? 0),
      pageViews: action("landing_page_view"), initiateCheckouts: action("initiate_checkout"),
      leads: action("lead"), source: "meta_api",
    };
  }

  /** Envia evento server-side (CAPI) com event_id para deduplicação com o pixel. */
  async sendCapiEvent(pixelId: string, event: {
    eventName: string; eventId: string; eventTime: number; eventSourceUrl?: string | null;
    valueCents?: number | null; currency?: string | null;
    email?: string | null; phone?: string | null; emailHash?: string | null; phoneHash?: string | null;
    fbp?: string | null; fbc?: string | null; clientIp?: string | null; userAgent?: string | null;
    testEventCode?: string | null;
  }): Promise<any> {
    if (!/^\d+$/.test(pixelId)) throw new Error("invalid pixel id");
    const userData: Record<string, unknown> = {};
    const em = event.emailHash ?? await hashPii(event.email); if (em) userData.em = [em];
    const ph = event.phoneHash ?? await hashPhone(event.phone); if (ph) userData.ph = [ph];
    if (event.fbp) userData.fbp = event.fbp;
    if (event.fbc) userData.fbc = event.fbc;
    if (event.clientIp) userData.client_ip_address = event.clientIp;
    if (event.userAgent) userData.client_user_agent = event.userAgent;
    const payload: any = {
      data: [{
        event_name: event.eventName, event_id: event.eventId, event_time: event.eventTime,
        action_source: "website", event_source_url: event.eventSourceUrl ?? undefined,
        user_data: userData,
        custom_data: event.valueCents != null
          ? { value: event.valueCents / 100, currency: event.currency ?? "BRL" } : undefined,
      }],
    };
    if (event.testEventCode) payload.test_event_code = event.testEventCode;
    return this.request(`/${pixelId}/events`, { method: "POST", body: JSON.stringify(payload) });
  }

  /** Pausa/ativa campanha, conjunto ou anúncio (escrita auditável na camada superior). */
  async setObjectStatus(objectId: string, status: "ACTIVE" | "PAUSED"): Promise<any> {
    return this.request(`/${objectId}`, { method: "POST", body: JSON.stringify({ status }) });
  }
  async setDailyBudget(objectId: string, dailyBudgetCents: number): Promise<any> {
    return this.request(`/${objectId}`, {
      method: "POST", body: JSON.stringify({ daily_budget: String(dailyBudgetCents) }),
    });
  }
}
