import type { Attribution, ParsedUtmValue, TrackingParameters } from "./types.ts";

const UTM_KEYS = ["utm_source", "utm_campaign", "utm_medium", "utm_content", "utm_term"] as const;

export function clean(value: unknown, max = 512): string | null {
  if (value === null || value === undefined) return null;
  const s = String(value).replace(/[\x00-\x1F\x7F]/g, "").trim().slice(0, max);
  return s.length ? s : null;
}

export function buildFbcFromFbclid(fbclid: string | null | undefined, tsMs = Date.now()): string | null {
  const id = clean(fbclid, 256);
  if (!id) return null;
  return `fb.1.${Math.floor(tsMs)}.${id}`;
}

/** Extrai parâmetros de rastreamento, click IDs e cookies Meta de uma URL ou objeto. */
export function extractTracking(input: string | Record<string, unknown>): TrackingParameters {
  const get = (k: string): string | null => {
    if (typeof input === "string") {
      try { return clean(new URL(input).searchParams.get(k)); } catch { return null; }
    }
    if (!input || typeof input !== "object") return null;
    const direct = (input as Record<string, unknown>)[k];
    if (direct !== undefined && direct !== null) return clean(direct);
    const lowerKey = Object.keys(input).find((key) => key.toLowerCase() === k.toLowerCase());
    return lowerKey ? clean((input as Record<string, unknown>)[lowerKey]) : null;
  };
  const fbclid = get("fbclid");
  const gclid = get("gclid");
  const ttclid = get("ttclid");
  const clickId = get("gbraid") ?? get("wbraid") ?? get("kwai_click_id") ?? get("msclkid") ?? get("click_id");
  const fbp = get("fbp") ?? get("_fbp");
  const fbc = get("fbc") ?? get("_fbc") ?? (fbclid ? buildFbcFromFbclid(fbclid) : null);

  const out: TrackingParameters = {
    src: get("src"),
    sck: get("sck"),
    xcod: get("xcod"),
    subid: get("subid") ?? get("subid1") ?? get("sub_id"),
    visitorId: get("visitor_id") ?? get("visitorId") ?? get("vid"),
    fbclid,
    gclid,
    ttclid,
    clickId,
    fbp,
    fbc,
  };
  for (const k of UTM_KEYS) out[k] = get(k);
  return out;
}

export function hasAnyUtm(t: TrackingParameters): boolean {
  return UTM_KEYS.some((k) => !!t[k]) ||
    !!t.src || !!t.xcod || !!t.subid ||
    !!t.fbclid || !!t.gclid || !!t.ttclid || !!t.clickId;
}

/** Padrão "nome|id" usado nos parâmetros dinâmicos da Meta/Google/TikTok: {{campaign.name}}|{{campaign.id}}. */
export function parseNameId(value: string | null | undefined): ParsedUtmValue {
  const v = clean(value);
  if (!v) return { name: null, externalId: null };
  const idx = v.lastIndexOf("|");
  if (idx > 0) {
    const name = clean(v.slice(0, idx));
    const id = clean(v.slice(idx + 1));
    if (id && /^[A-Za-z0-9_.-]+$/.test(id)) return { name, externalId: id };
  }
  return { name: v, externalId: null };
}

function inferSourceFromClickId(t: TrackingParameters): string | null {
  if (t.fbclid) return "meta";
  if (t.gclid) return "google";
  if (t.ttclid) return "tiktok";
  if (t.clickId) return "paid_click";
  return null;
}

export function attributionFromTracking(t: TrackingParameters, source: Attribution["attributionSource"]): Attribution {
  let campaign = parseNameId(t.utm_campaign);
  const adset = parseNameId(t.utm_medium);
  const ad = parseNameId(t.utm_content);
  if (!campaign.name && !campaign.externalId && (t.subid || t.src || t.xcod)) {
    const fallback = parseNameId(t.subid ?? t.src ?? t.xcod);
    if (fallback.name || fallback.externalId) campaign = fallback;
  }
  const attributed = hasAnyUtm(t);
  return {
    trafficSource: clean(t.utm_source) ?? (attributed ? inferSourceFromClickId(t) : null),
    campaignName: campaign.name, campaignExternalId: campaign.externalId,
    adsetName: adset.name, adsetExternalId: adset.externalId,
    adName: ad.name, adExternalId: ad.externalId,
    placement: clean(t.utm_term),
    attributionSource: attributed ? source : "none",
    unattributedReason: attributed ? null : "missing_tracking_params",
  };
}

/** Modelo de parâmetros para colar no anúncio da Meta (documentado publicamente). */
export const META_UTM_TEMPLATE =
  "utm_source=facebook&utm_campaign={{campaign.name}}|{{campaign.id}}" +
  "&utm_medium={{adset.name}}|{{adset.id}}&utm_content={{ad.name}}|{{ad.id}}" +
  "&utm_term={{placement}}";

export const UTM_NETWORK_TEMPLATES: Record<string, { label: string; query: string }> = {
  meta: {
    label: "Meta Ads (Facebook / Instagram)",
    query: META_UTM_TEMPLATE,
  },
  google: {
    label: "Google Ads (Search / YouTube / Display)",
    query:
      "utm_source=google&utm_campaign={_campaignname}|{campaignid}" +
      "&utm_medium={_adgroupname}|{adgroupid}&utm_content={creative}&utm_term={keyword}",
  },
  tiktok: {
    label: "TikTok Ads",
    query:
      "utm_source=tiktok&utm_campaign=__CAMPAIGN_NAME__|__CAMPAIGN_ID__" +
      "&utm_medium=__AID_NAME__|__AID__&utm_content=__CID_NAME__|__CID__&utm_term=__PLACEMENT__",
  },
  kwai: {
    label: "Kwai Ads",
    query:
      "utm_source=kwai&utm_campaign={{campaign_name}}|{{campaign_id}}" +
      "&utm_medium={{unit_name}}|{{unit_id}}&utm_content={{creative_name}}|{{creative_id}}",
  },
  taboola: {
    label: "Taboola Native Ads",
    query:
      "utm_source=taboola&utm_campaign={campaign_name}|{campaign_id}" +
      "&utm_medium={site}|{site_id}&utm_content={campaign_item_id}",
  },
};

/** Constrói URL final com UTMs preservando query existente e macros dinâmicas das redes. */
export function buildUtmUrl(baseUrl: string, params: Record<string, string | null | undefined> | string): string {
  const trimmed = String(baseUrl ?? "").trim();
  if (!trimmed) throw new Error("base_url obrigatória");
  const u = new URL(trimmed);
  if (!["http:", "https:"].includes(u.protocol)) throw new Error("protocolo inválido");
  const hash = u.hash;
  u.hash = "";
  const baseWithoutHash = u.toString();
  const sep = u.search ? "&" : "?";

  if (typeof params === "string") {
    const q = params.replace(/^[?&]+/, "").trim();
    return q ? `${baseWithoutHash}${sep}${q}${hash}` : `${baseWithoutHash}${hash}`;
  }
  const parts: string[] = [];
  for (const [k, rawVal] of Object.entries(params)) {
    const val = clean(rawVal, 256);
    if (!val) continue;
    // Preserva macros dinâmicas {{...}}, {...}, __...__ sem escapar chaves/pipes.
    const isMacro = /(\{\{.+?\}\}|\{[a-zA-Z0-9_]+\}|__[A-Z0-9_]+__)/.test(val);
    const encodedVal = isMacro ? val.replace(/\s+/g, "%20") : encodeURIComponent(val);
    parts.push(`${encodeURIComponent(k)}=${encodedVal}`);
  }
  return parts.length ? `${baseWithoutHash}${sep}${parts.join("&")}${hash}` : `${baseWithoutHash}${hash}`;
}
