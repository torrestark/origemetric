// Adaptadores de webhooks para múltiplos gateways e checkouts com validação criptográfica.
// Implementação pura e auditável, sem dependências externas (WebCrypto HMAC/timingSafeEqual).
import {
  hashPhone, hashPii, hmacBase64, hmacHex, maskEmail, timingSafeEqual,
} from "./crypto.ts";
import {
  extractConversionContext, intCents, mapStatus, normalizeOrder, parseIsoDate, toCentsFromDecimal,
} from "./orders.ts";
import { clean, extractTracking } from "./utm.ts";
import type { NormalizedOrder } from "./types.ts";

export interface GatewaySpec {
  id: string;
  name: string;
  signatureHeader: string;
  authMethod: "hmac-sha256-hex" | "hmac-sha256-base64" | "stripe-v1" | "kiwify-hmac" | "hottok" | "secret-or-hmac";
  descriptionPt: string;
  descriptionEn: string;
}

export const SUPPORTED_GATEWAYS: GatewaySpec[] = [
  {
    id: "generic",
    name: "Webhook Universal / Checkout Próprio",
    signatureHeader: "X-Webhook-Signature (HMAC-SHA256) ou X-Api-Token",
    authMethod: "secret-or-hmac",
    descriptionPt: "Aceita JSON padrão ou envelope de pagamento com token de API e/ou assinatura HMAC-SHA256.",
    descriptionEn: "Accepts standard order JSON or payment envelope with API token and/or HMAC-SHA256 signature.",
  },
  {
    id: "hotmart",
    name: "Hotmart (Webhook v2)",
    signatureHeader: "X-Hotmart-Hottok",
    authMethod: "hottok",
    descriptionPt: "Recebe eventos PURCHASE_APPROVED, WAITING_PAYMENT, REFUNDED, CANCELED e CHARGEBACK com validação Hottok.",
    descriptionEn: "Receives PURCHASE_APPROVED, WAITING_PAYMENT, REFUNDED, CANCELED and CHARGEBACK events with Hottok check.",
  },
  {
    id: "kiwify",
    name: "Kiwify",
    signatureHeader: "?signature= (HMAC-SHA1/SHA256) ou X-Kiwify-Signature",
    authMethod: "kiwify-hmac",
    descriptionPt: "Valida assinatura HMAC oficial da Kiwify e extrai TrackingParameters (utm_*, src, sck) e comissões.",
    descriptionEn: "Verifies Kiwify HMAC signature and extracts TrackingParameters (utm_*, src, sck) and commissions.",
  },
  {
    id: "stripe",
    name: "Stripe",
    signatureHeader: "Stripe-Signature (t=...,v1=...)",
    authMethod: "stripe-v1",
    descriptionPt: "Verifica assinatura v1 com janela anti-replay (5 min) e extrai UTMs de metadata / client_reference_id.",
    descriptionEn: "Verifies v1 signature with 5-min anti-replay window and extracts UTMs from metadata / client_reference_id.",
  },
  {
    id: "shopify",
    name: "Shopify",
    signatureHeader: "X-Shopify-Hmac-Sha256 (Base64)",
    authMethod: "hmac-sha256-base64",
    descriptionPt: "Verifica HMAC-SHA256 Base64 oficial e extrai UTMs de landing_site e note_attributes.",
    descriptionEn: "Verifies official Base64 HMAC-SHA256 and extracts UTMs from landing_site and note_attributes.",
  },
  {
    id: "kirvano",
    name: "Kirvano / Cakto / PerfectPay",
    signatureHeader: "X-Webhook-Signature ou X-Webhook-Secret",
    authMethod: "secret-or-hmac",
    descriptionPt: "Compatível com checkouts nacionais de resposta direta (Pix, cartão, reembolso e UTMs).",
    descriptionEn: "Compatible with direct-response checkouts (Pix, card, refund and UTMs).",
  },
  {
    id: "yampi",
    name: "Yampi / Cartpanda",
    signatureHeader: "X-Yampi-Hmac-Sha256 ou X-Webhook-Signature",
    authMethod: "secret-or-hmac",
    descriptionPt: "Compatível com checkouts de e-commerce/dropshipping com HMAC-SHA256 ou token dedicado.",
    descriptionEn: "Compatible with e-commerce/dropshipping checkouts using HMAC-SHA256 or dedicated token.",
  },
];

export function gatewaySpecById(gateway: string): GatewaySpec | null {
  const id = gateway.trim().toLowerCase();
  return SUPPORTED_GATEWAYS.find((g) => g.id === id) ?? null;
}

/**
 * Valida a assinatura criptográfica do webhook contra o segredo configurado no endpoint.
 * Nunca lança erro com o segredo; retorna true/false em tempo constante.
 */
export async function verifyGatewaySignature(
  gateway: string,
  rawBody: string,
  headers: Headers,
  url: URL,
  secret: string,
  nowSec = Math.floor(Date.now() / 1000),
): Promise<boolean> {
  if (!secret) return false;
  const gw = gateway.trim().toLowerCase();

  if (gw === "hotmart") {
    const hottok = headers.get("x-hotmart-hottok") ?? url.searchParams.get("hottok") ?? "";
    return hottok.length > 0 && timingSafeEqual(hottok, secret);
  }

  if (gw === "stripe") {
    const sigHeader = headers.get("stripe-signature") ?? "";
    const parts = sigHeader.split(",").map((p) => p.trim());
    const tPart = parts.find((p) => p.startsWith("t="));
    const v1Parts = parts.filter((p) => p.startsWith("v1=")).map((p) => p.slice(3));
    if (!tPart || !v1Parts.length) return false;
    const ts = Number(tPart.slice(2));
    if (!Number.isFinite(ts) || Math.abs(nowSec - ts) > 300) return false;
    const expected = await hmacHex(secret, `${ts}.${rawBody}`, "SHA-256");
    return v1Parts.some((sig) => timingSafeEqual(sig.toLowerCase(), expected.toLowerCase()));
  }

  if (gw === "shopify") {
    const hmac = headers.get("x-shopify-hmac-sha256") ?? "";
    if (!hmac) return false;
    const expected = await hmacBase64(secret, rawBody, "SHA-256");
    return timingSafeEqual(hmac, expected);
  }

  if (gw === "kiwify") {
    const sig = (url.searchParams.get("signature") ?? headers.get("x-kiwify-signature") ?? "").trim().toLowerCase();
    if (!sig) return false;
    const sha1 = (await hmacHex(secret, rawBody, "SHA-1")).toLowerCase();
    if (timingSafeEqual(sig, sha1)) return true;
    const sha256 = (await hmacHex(secret, rawBody, "SHA-256")).toLowerCase();
    return timingSafeEqual(sig, sha256);
  }

  // generic, kirvano, yampi, cartpanda, etc.: aceita HMAC-SHA256 (hex ou base64) ou header de segredo exato.
  const sigCandidate = (
    headers.get("x-webhook-signature") ??
    headers.get("x-yampi-hmac-sha256") ??
    headers.get("x-hub-signature-256") ??
    ""
  ).trim().replace(/^sha256=/i, "");

  if (sigCandidate) {
    const hex = await hmacHex(secret, rawBody, "SHA-256");
    if (timingSafeEqual(sigCandidate.toLowerCase(), hex.toLowerCase())) return true;
    const b64 = await hmacBase64(secret, rawBody, "SHA-256");
    if (timingSafeEqual(sigCandidate, b64)) return true;
    return false;
  }

  const directSecret = headers.get("x-webhook-secret") ?? url.searchParams.get("webhook_secret") ?? "";
  return directSecret.length > 0 && timingSafeEqual(directSecret, secret);
}

/** Traduz o payload específico de cada gateway para NormalizedOrder. */
export async function parseGatewayWebhook(
  gateway: string,
  payload: any,
  headers?: Headers,
): Promise<NormalizedOrder> {
  if (!payload || typeof payload !== "object") {
    throw new Error("payload inválido: esperado objeto JSON");
  }
  const gw = gateway.trim().toLowerCase();

  if (gw === "hotmart") {
    const data = payload.data ?? {};
    const purchase = data.purchase ?? {};
    const buyer = data.buyer ?? {};
    const product = data.product ?? {};
    const orderId = clean(purchase.transaction ?? payload.transaction ?? payload.id, 128);
    if (!orderId) throw new Error("Hotmart: purchase.transaction obrigatório");
    const status = mapStatus(payload.event ?? purchase.status);
    if (!status) throw new Error(`Hotmart: evento/status desconhecido (${String(payload.event ?? purchase.status)})`);
    const grossCents = purchase.price?.value !== undefined
      ? toCentsFromDecimal(purchase.price.value)
      : intCents(purchase.full_price?.value ? toCentsFromDecimal(purchase.full_price.value) : 0);
    const commissions: any[] = Array.isArray(data.commissions) ? data.commissions : [];
    const producerComm = commissions.find((c) => String(c?.source ?? "").toUpperCase() !== "MARKETPLACE");
    const marketplaceFee = commissions
      .filter((c) => String(c?.source ?? "").toUpperCase() === "MARKETPLACE")
      .reduce((acc, c) => acc + toCentsFromDecimal(c?.value ?? 0), 0);
    const netCents = producerComm?.value !== undefined
      ? toCentsFromDecimal(producerComm.value)
      : Math.max(0, grossCents - marketplaceFee);
    const origin = purchase.origin ?? {};
    const tracking = extractTracking({
      ...(payload.trackingParameters ?? {}),
      ...(origin ?? {}),
      sck: origin.sck ?? purchase.sck ?? payload.sck,
      xcod: origin.xcod ?? purchase.xcod ?? payload.xcod,
      src: origin.src ?? purchase.src ?? payload.src,
    });
    const createdAt = parseIsoDate(purchase.order_date ?? payload.creation_date) ?? new Date().toISOString();
    const approvedAt = status === "approved"
      ? (parseIsoDate(purchase.approved_date ?? payload.creation_date) ?? createdAt)
      : null;
    return {
      orderId,
      platform: "hotmart",
      paymentMethod: clean(purchase.payment?.type ?? purchase.payment_method, 32)?.toLowerCase() ?? null,
      status,
      createdAt,
      approvedAt,
      refundedAt: (status === "refunded" || status === "chargeback") ? new Date().toISOString() : null,
      currency: (clean(purchase.price?.currency_value ?? "BRL", 3) ?? "BRL").toUpperCase(),
      grossCents,
      gatewayFeeCents: marketplaceFee,
      netCents,
      productCostCents: 0,
      customerName: clean(buyer.name, 256),
      customerEmailHash: await hashPii(buyer.email),
      customerPhoneHash: await hashPhone(buyer.checkout_phone ?? buyer.phone),
      customerEmailMasked: maskEmail(buyer.email),
      products: [{
        id: clean(product.id ?? product.ucode, 128),
        name: clean(product.name, 256) ?? "Produto Hotmart",
        quantity: 1,
        priceCents: grossCents,
      }],
      tracking,
      conversion: extractConversionContext(payload),
      isTest: payload.isTest === true || String(purchase.transaction ?? "").startsWith("HP_TEST_"),
      raw: payload,
    };
  }

  if (gw === "kiwify") {
    const orderId = clean(payload.order_id ?? payload.order_ref ?? payload.id, 128);
    if (!orderId) throw new Error("Kiwify: order_id obrigatório");
    const status = mapStatus(payload.order_status ?? payload.webhook_event_type ?? payload.status);
    if (!status) throw new Error(`Kiwify: order_status desconhecido (${String(payload.order_status)})`);
    const comm = payload.Commissions ?? payload.commissions ?? {};
    const product = payload.Product ?? payload.product ?? {};
    const customer = payload.Customer ?? payload.customer ?? {};
    const grossCents = intCents(comm.charge_amount ?? payload.amount_cents, toCentsFromDecimal(payload.amount ?? 0));
    const netCents = intCents(comm.my_commission ?? comm.net_amount, grossCents);
    const gatewayFeeCents = Math.max(0, grossCents - netCents);
    const tracking = extractTracking(payload.TrackingParameters ?? payload.trackingParameters ?? payload);
    const createdAt = parseIsoDate(payload.created_at) ?? new Date().toISOString();
    return {
      orderId,
      platform: "kiwify",
      paymentMethod: clean(payload.payment_method, 32)?.toLowerCase() ?? null,
      status,
      createdAt,
      approvedAt: status === "approved" ? (parseIsoDate(payload.approved_date) ?? createdAt) : null,
      refundedAt: (status === "refunded" || status === "chargeback")
        ? (parseIsoDate(payload.refunded_at) ?? new Date().toISOString())
        : null,
      currency: (clean(comm.currency ?? payload.currency ?? "BRL", 3) ?? "BRL").toUpperCase(),
      grossCents,
      gatewayFeeCents,
      netCents,
      productCostCents: 0,
      customerName: clean(customer.full_name ?? customer.first_name, 256),
      customerEmailHash: await hashPii(customer.email),
      customerPhoneHash: await hashPhone(customer.mobile ?? customer.phone),
      customerEmailMasked: maskEmail(customer.email),
      products: [{
        id: clean(product.product_id ?? product.id, 128),
        name: clean(product.product_name ?? product.name, 256) ?? "Produto Kiwify",
        quantity: 1,
        priceCents: grossCents,
      }],
      tracking,
      conversion: extractConversionContext(payload),
      isTest: payload.isTest === true || payload.test === true,
      raw: payload,
    };
  }

  if (gw === "stripe") {
    const obj = payload.data?.object ?? payload;
    const eventType = String(payload.type ?? "");
    const rawOrderId = clean(obj.payment_intent ?? obj.charge ?? obj.id, 128);
    if (!rawOrderId) throw new Error("Stripe: data.object.id obrigatório");
    let status = eventType === "checkout.session.completed"
      ? (obj.payment_status === "paid" || obj.payment_status === "no_payment_required" ? "approved" as const : "pending" as const)
      : mapStatus(eventType);
    if (eventType === "charge.refunded" && obj.refunded !== true && Number(obj.amount_refunded ?? 0) < Number(obj.amount ?? 0)) {
      throw new Error("Stripe: partial refunds require reconciliation; no full refund applied");
    }
    if (!status) {
      if (obj.refunded === true) status = "refunded";
      else if (obj.payment_status === "paid" || obj.status === "succeeded") status = "approved";
      else if (obj.payment_status === "unpaid" || obj.status === "open") status = "pending";
      else status = mapStatus(obj.status);
    }
    if (!status) throw new Error(`Stripe: evento/status não mapeado (${eventType || obj.status})`);
    const grossCents = intCents(obj.amount_total ?? obj.amount ?? obj.amount_received, 0);
    const feeCents = intCents(obj.application_fee_amount ?? 0, 0);
    const meta = obj.metadata ?? {};
    const tracking = extractTracking(meta);
    if (!tracking.visitorId) tracking.visitorId = clean(obj.client_reference_id ?? meta.visitor_id, 128);
    const customerDetails = obj.customer_details ?? obj.billing_details ?? {};
    const createdAt = parseIsoDate(obj.created ?? payload.created) ?? new Date().toISOString();
    return {
      orderId: rawOrderId,
      platform: "stripe",
      paymentMethod: clean(Array.isArray(obj.payment_method_types) ? obj.payment_method_types[0] : obj.payment_method, 32),
      status,
      createdAt,
      approvedAt: status === "approved" ? createdAt : null,
      refundedAt: (status === "refunded" || status === "chargeback") ? new Date().toISOString() : null,
      currency: (clean(obj.currency ?? "BRL", 3) ?? "BRL").toUpperCase(),
      grossCents,
      gatewayFeeCents: feeCents,
      netCents: Math.max(0, grossCents - feeCents),
      productCostCents: 0,
      customerName: clean(customerDetails.name, 256),
      customerEmailHash: await hashPii(customerDetails.email ?? obj.receipt_email ?? obj.customer_email),
      customerPhoneHash: await hashPhone(customerDetails.phone),
      customerEmailMasked: maskEmail(customerDetails.email ?? obj.receipt_email ?? obj.customer_email),
      products: [{
        id: clean(meta.product_id, 128),
        name: clean(meta.product_name ?? obj.description, 256) ?? "Stripe Checkout",
        quantity: 1,
        priceCents: grossCents,
      }],
      tracking,
      conversion: extractConversionContext(payload),
      isTest: payload.livemode === false || obj.livemode === false || payload.isTest === true,
      raw: payload,
    };
  }

  if (gw === "shopify") {
    const topic = headers?.get("x-shopify-topic") ?? payload.topic ?? "";
    if (topic === "refunds/create" || payload.financial_status === "partially_refunded") {
      throw new Error("Shopify: partial/refund resource requires reconciliation; send full order snapshot after full refund");
    }
    const orderId = clean(payload.order_id ?? payload.id ?? payload.order_number, 128);
    if (!orderId) throw new Error("Shopify: id do pedido obrigatório");
    let status = mapStatus(topic);
    if (!status) {
      if (payload.cancelled_at) status = "cancelled";
      else status = mapStatus(payload.financial_status);
    }
    if (!status) throw new Error(`Shopify: status desconhecido (${String(topic || payload.financial_status)})`);
    const grossCents = toCentsFromDecimal(payload.total_price ?? payload.subtotal_price ?? 0);
    const noteAttrs: Record<string, unknown> = {};
    if (Array.isArray(payload.note_attributes)) {
      for (const attr of payload.note_attributes) {
        if (attr?.name) noteAttrs[String(attr.name)] = attr.value;
      }
    }
    const landingTracking = payload.landing_site
      ? extractTracking(String(payload.landing_site).startsWith("http")
        ? String(payload.landing_site)
        : `https://shopify.local${String(payload.landing_site).startsWith("/") ? "" : "/"}${payload.landing_site}`)
      : {};
    const attrTracking = extractTracking(noteAttrs);
    const tracking = { ...landingTracking, ...Object.fromEntries(Object.entries(attrTracking).filter(([, v]) => v)) };
    const customer = payload.customer ?? {};
    const email = payload.email ?? payload.contact_email ?? customer.email;
    const phone = payload.phone ?? customer.phone ?? payload.billing_address?.phone;
    const items: any[] = Array.isArray(payload.line_items) ? payload.line_items : [];
    const createdAt = parseIsoDate(payload.created_at) ?? new Date().toISOString();
    return {
      orderId,
      platform: "shopify",
      paymentMethod: clean(Array.isArray(payload.payment_gateway_names) ? payload.payment_gateway_names[0] : "shopify", 32),
      status,
      createdAt,
      approvedAt: status === "approved" ? (parseIsoDate(payload.processed_at) ?? createdAt) : null,
      refundedAt: status === "refunded" ? new Date().toISOString() : null,
      currency: (clean(payload.currency ?? "BRL", 3) ?? "BRL").toUpperCase(),
      grossCents,
      gatewayFeeCents: 0,
      netCents: grossCents,
      productCostCents: 0,
      customerName: clean([customer.first_name, customer.last_name].filter(Boolean).join(" ") || payload.billing_address?.name, 256),
      customerEmailHash: await hashPii(email),
      customerPhoneHash: await hashPhone(phone),
      customerEmailMasked: maskEmail(email),
      products: items.length
        ? items.map((i) => ({
            id: clean(i.product_id ?? i.sku, 128),
            name: clean(i.title ?? i.name, 256) ?? "Item Shopify",
            quantity: Math.max(1, intCents(i.quantity, 1)),
            priceCents: toCentsFromDecimal(i.price ?? 0),
          }))
        : [{ id: null, name: "Pedido Shopify", quantity: 1, priceCents: grossCents }],
      tracking,
      conversion: extractConversionContext(payload),
      isTest: payload.test === true || payload.isTest === true,
      raw: payload,
    };
  }

  // kirvano, yampi, cartpanda, generic e outros checkouts compatíveis
  const normalized = await normalizeOrder(payload);
  if (gw && gw !== "generic" && normalized.platform === "generic") {
    normalized.platform = gw;
  }
  return normalized;
}
