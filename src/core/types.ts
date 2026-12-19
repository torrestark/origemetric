// Tipos centrais. Dinheiro sempre em centavos (inteiro). Tempo em ISO-8601 UTC.
export type OrderStatus =
  | "pending" | "approved" | "refused" | "cancelled" | "refunded" | "chargeback";

export type AttributionModel = "last_touch" | "first_touch" | "linear";

export interface TrackingParameters {
  src?: string | null;
  sck?: string | null;
  xcod?: string | null;
  subid?: string | null;
  visitorId?: string | null;
  utm_source?: string | null;
  utm_campaign?: string | null;
  utm_medium?: string | null;
  utm_content?: string | null;
  utm_term?: string | null;
  fbclid?: string | null;
  gclid?: string | null;
  ttclid?: string | null;
  clickId?: string | null;
  fbp?: string | null;
  fbc?: string | null;
}

export interface ConversionContextInput {
  consent?: boolean;
  event_source_url?: string | null;
  user_agent?: string | null;
  fbp?: string | null;
  fbc?: string | null;
}

export interface NormalizedOrder {
  orderId: string;
  platform: string;
  paymentMethod: string | null;
  status: OrderStatus;
  createdAt: string;
  approvedAt: string | null;
  refundedAt?: string | null;
  currency: string;
  grossCents: number;
  gatewayFeeCents: number;
  netCents: number;
  productCostCents: number;
  customerName: string | null;
  customerEmailHash: string | null;
  customerPhoneHash: string | null;
  customerEmailMasked: string | null;
  products: Array<{ id: string | null; name: string; quantity: number; priceCents: number }>;
  tracking: TrackingParameters;
  conversion?: ConversionContextInput | null;
  isTest: boolean;
  raw: unknown;
}

export interface ParsedUtmValue { name: string | null; externalId: string | null }

export interface Attribution {
  trafficSource: string | null;
  campaignName: string | null; campaignExternalId: string | null;
  adsetName: string | null; adsetExternalId: string | null;
  adName: string | null; adExternalId: string | null;
  placement: string | null;
  attributionSource: "order_utm" | "visitor_touch" | "identity_stitch" | "none";
  unattributedReason?: string | null;
}
