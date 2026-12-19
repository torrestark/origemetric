import { clean, extractTracking } from "./utm.ts";
import { hashPhone, hashPii, maskEmail } from "./crypto.ts";
import type { ConversionContextInput, NormalizedOrder, OrderStatus } from "./types.ts";

// Mapa universal de status de gateways/plataformas -> status interno.
const STATUS_MAP: Record<string, OrderStatus> = {
  waiting_payment: "pending", pending: "pending", aguardando: "pending", pix_generated: "pending",
  billet_printed: "pending", boleto_printed: "pending", waiting: "pending", authorized: "pending",
  generated: "pending", created: "pending", unpaid: "pending", open: "pending",
  "order.created": "pending", "payment.pending": "pending", "purchase_waiting_payment": "pending",
  "purchase_billet_printed": "pending",

  paid: "approved", approved: "approved", aprovado: "approved", completed: "approved", succeeded: "approved",
  complete: "approved", confirmed: "approved", "payment.approved": "approved", "payment.succeeded": "approved",
  "order.paid": "approved", "orders/paid": "approved", "purchase_approved": "approved",
  "purchase_complete": "approved", "checkout.session.completed": "approved",
  "checkout.session.async_payment_succeeded": "approved", "payment_intent.succeeded": "approved",

  refused: "refused", declined: "refused", recusado: "refused", failed: "refused", denied: "refused",
  "payment.refused": "refused", "payment.failed": "refused", "checkout.session.async_payment_failed": "refused",

  cancelled: "cancelled", canceled: "cancelled", cancelado: "cancelled", expired: "cancelled",
  voided: "cancelled", abandoned: "cancelled", "order.cancelled": "cancelled", "orders/cancelled": "cancelled",
  "purchase_canceled": "cancelled", "purchase_expired": "cancelled",

  refunded: "refunded", reembolsado: "refunded", refund: "refunded",
  "payment.refunded": "refunded", "charge.refunded": "refunded", "refunds/create": "refunded",
  "purchase_refunded": "refunded", "purchase_protest": "refunded",

  chargeback: "chargeback", chargedback: "chargeback", disputed: "chargeback", dispute: "chargeback",
  "payment.chargeback": "chargeback", "charge.dispute.created": "chargeback", "purchase_chargeback": "chargeback",
};

export function mapStatus(raw: unknown): OrderStatus | null {
  if (!raw) return null;
  return STATUS_MAP[String(raw).trim().toLowerCase()] ?? null;
}

// Transições válidas. Reenvio do mesmo status é idempotente (não é transição).
const TRANSITIONS: Record<OrderStatus, OrderStatus[]> = {
  pending: ["approved", "refused", "cancelled"],
  approved: ["refunded", "chargeback"],
  refused: ["pending", "approved"],
  cancelled: ["pending", "approved"],
  refunded: ["chargeback"],
  chargeback: [],
};

export function canTransition(from: OrderStatus, to: OrderStatus): boolean {
  return from === to || TRANSITIONS[from].includes(to);
}

export function toCentsFromDecimal(value: unknown, fallback = 0): number {
  if (value === null || value === undefined || value === "") return fallback;
  const n = typeof value === "string" ? Number(value.replace(",", ".")) : Number(value);
  const cents=Math.round(n*100);
  if (!Number.isFinite(n) || !Number.isSafeInteger(cents) || cents < 0) throw new Error("invalid monetary amount");
  return cents;
}

export function intCents(value: unknown, fallback = 0): number {
  if (value === null || value === undefined || value === "") return fallback;
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 0) throw new Error("invalid integer amount");
  return n;
}

export function parseIsoDate(value: unknown): string | null {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "number" && Number.isFinite(value)) {
    // Suporta epoch em segundos (ex.: Stripe, Hotmart) ou milissegundos.
    const ms = value < 1e12 ? value * 1000 : value;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  const s = String(value).trim();
  if (/^\d{10,13}$/.test(s)) {
    const num = Number(s);
    const ms = s.length <= 10 ? num * 1000 : num;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(s) ? s.replace(" ", "T") + "Z" : s;
  const d = new Date(normalized);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

export function extractConversionContext(payload: any): ConversionContextInput | null {
  const c = payload?.conversion ?? payload?.data?.conversion;
  if (!c || typeof c !== "object") return null;
  return {
    consent: c.consent === true,
    event_source_url: clean(c.event_source_url, 2048),
    user_agent: clean(c.user_agent, 1024),
    fbp: clean(c.fbp, 256),
    fbc: clean(c.fbc, 256),
  };
}

/**
 * Normaliza um payload de venda universal. Aceita:
 * 1) formato documentado (orderId/platform/status/customer/products/trackingParameters/commission);
 * 2) formato genérico plano (order_id/status/amount_cents/utm_*);
 * 3) formato envelope de gateway ({ event: "payment.approved", data: { id, amount_cents, metadata, customer } }).
 */
export async function normalizeOrder(payload: any): Promise<NormalizedOrder> {
  if (!payload || typeof payload !== "object") throw new Error("payload inválido: esperado objeto JSON");
  const base = (payload.data && typeof payload.data === "object" && !payload.orderId && !payload.order_id)
    ? payload.data
    : payload;

  const orderId = clean(
    payload.orderId ?? payload.order_id ?? base.orderId ?? base.order_id ?? base.transaction_id ?? base.id,
    128,
  );
  if (!orderId) throw new Error("orderId é obrigatório");

  const rawStatus = payload.status ?? payload.payment_status ?? payload.order_status ??
    base.status ?? base.payment_status ?? payload.event;
  const status = mapStatus(rawStatus);
  if (!status) throw new Error(`status desconhecido: ${String(rawStatus)}`);

  const commission = payload.commission ?? base.commission ?? {};
  const productsRaw: any[] = Array.isArray(payload.products ?? base.products)
    ? (payload.products ?? base.products)
    : (base.product ? [base.product] : []);
  const products = productsRaw.map((p) => ({
    id: clean(p?.id ?? p?.sku, 128),
    name: clean(p?.name ?? p?.title, 256) ?? "Produto",
    quantity: Math.max(1, intCents(p?.quantity, 1)),
    priceCents: p?.priceInCents !== undefined || p?.price_cents !== undefined
      ? intCents(p?.priceInCents ?? p?.price_cents)
      : (typeof p?.price === "string" && p.price.includes(".") ? toCentsFromDecimal(p.price) : intCents(p?.price)),
  }));
  const productsGross = products.reduce((sum, p) => sum + p.priceCents * p.quantity, 0);
  const grossCents = intCents(
    commission.totalPriceInCents ?? base.amount_cents ?? base.total_cents ?? base.gross_cents ??
      payload.amount_cents ?? payload.total_cents ?? payload.gross_cents,
    productsGross,
  );
  const gatewayFeeCents = intCents(
    commission.gatewayFeeInCents ?? base.fee_cents ?? base.gateway_fee_cents ??
      payload.fee_cents ?? payload.gateway_fee_cents,
  );
  const netCents = intCents(
    commission.userCommissionInCents ?? base.net_cents ?? payload.net_cents,
    Math.max(0, grossCents - gatewayFeeCents),
  );
  const customer = payload.customer ?? base.customer ?? base.buyer ?? {};
  const trackingSource = payload.trackingParameters ?? payload.tracking ??
    base.trackingParameters ?? base.tracking ?? base.metadata ?? base;
  const tracking = extractTracking(trackingSource);
  if (!tracking.visitorId) {
    tracking.visitorId = clean(
      payload.visitor_id ?? base.visitor_id ?? customer.visitor_id ?? base.metadata?.visitor_id,
      128,
    );
  }

  const createdAt = parseIsoDate(
    payload.createdAt ?? payload.created_at ?? base.createdAt ?? base.created_at ?? base.paid_at,
  ) ?? new Date().toISOString();
  const approvedAt = status === "approved"
    ? (parseIsoDate(payload.approvedDate ?? payload.approved_at ?? base.approved_at ?? base.paid_at) ?? createdAt)
    : null;
  const refundedAt = (status === "refunded" || status === "chargeback")
    ? (parseIsoDate(payload.refundedAt ?? payload.refunded_at ?? base.refunded_at) ?? new Date().toISOString())
    : null;

  return {
    orderId,
    platform: clean(payload.platform ?? base.platform, 64) ?? "generic",
    paymentMethod: clean(payload.paymentMethod ?? payload.payment_method ?? base.payment_method ?? base.method, 32),
    status,
    createdAt,
    approvedAt,
    refundedAt,
    currency: (clean(commission.currency ?? base.currency ?? payload.currency, 3) ?? "BRL").toUpperCase(),
    grossCents,
    gatewayFeeCents,
    netCents,
    productCostCents: intCents(payload.product_cost_cents ?? base.product_cost_cents ?? commission.productCostInCents),
    customerName: clean(customer.name ?? customer.full_name, 256),
    customerEmailHash: await hashPii(customer.email),
    customerPhoneHash: await hashPhone(customer.phone ?? customer.mobile),
    customerEmailMasked: maskEmail(customer.email),
    products,
    tracking,
    conversion: extractConversionContext(payload),
    isTest: payload.isTest === true || payload.is_test === true || base.isTest === true,
    raw: payload,
  };
}
