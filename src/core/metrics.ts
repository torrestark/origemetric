// Cálculos financeiros em centavos inteiros. Divisão por zero retorna null (nunca NaN/Infinity na API).
export interface OrderAggregate {
  approvedCount: number;
  pendingCount: number;
  refusedCount?: number;
  cancelledCount?: number;
  refundedCount: number;
  chargebackCount: number;
  grossCents: number;
  netCents: number;
  pendingNetCents: number;
  cancelledCents?: number;
  refusedCents?: number;
  refundedCents: number;
  chargebackCents: number;
  productCostCents: number;
  feesCents: number;
  attributedApprovedCount?: number;
  unattributedApprovedCount?: number;
}

export interface SpendAggregate {
  spendCents: number;
  impressions: number;
  clicks: number;
  pageViews: number;
  initiateCheckouts: number;
  leads: number;
}

export function div(n: number, d: number): number | null {
  if (!d || !Number.isFinite(n / d)) return null;
  return Math.round((n / d) * 10000) / 10000;
}

export function summarize(
  orders: OrderAggregate,
  spend: SpendAggregate,
  customCostsCents = 0,
  taxesCents = 0,
) {
  const refused = orders.refusedCount ?? 0;
  const cancelled = orders.cancelledCount ?? 0;
  const totalOrders =
    orders.approvedCount + orders.pendingCount + refused + cancelled + orders.refundedCount + orders.chargebackCount;
  const profitCents =
    orders.netCents - spend.spendCents - orders.productCostCents - customCostsCents - taxesCents;
  const totalInvestmentCents =
    spend.spendCents + orders.productCostCents + customCostsCents + taxesCents;
  const approvalDenom = orders.approvedCount + orders.pendingCount + refused + cancelled;
  const attributed = orders.attributedApprovedCount ?? orders.approvedCount;

  return {
    orders: {
      total: totalOrders,
      approved: orders.approvedCount,
      pending: orders.pendingCount,
      refused,
      cancelled,
      refunded: orders.refundedCount,
      chargeback: orders.chargebackCount,
      attributedApproved: attributed,
      unattributedApproved: orders.unattributedApprovedCount ?? Math.max(0, orders.approvedCount - attributed),
    },
    revenue: {
      grossCents: orders.grossCents,
      netCents: orders.netCents,
      pendingNetCents: orders.pendingNetCents,
      cancelledCents: (orders.cancelledCents ?? 0) + (orders.refusedCents ?? 0),
      refundedCents: orders.refundedCents,
      chargebackCents: orders.chargebackCents,
    },
    ads: {
      spendCents: spend.spendCents,
      impressions: spend.impressions,
      clicks: spend.clicks,
      pageViews: spend.pageViews,
      initiateCheckouts: spend.initiateCheckouts,
      leads: spend.leads,
      ctr: div(spend.clicks, spend.impressions),
      cpcCents: spend.clicks ? Math.round(spend.spendCents / spend.clicks) : null,
      cpmCents: spend.impressions ? Math.round((spend.spendCents / spend.impressions) * 1000) : null,
    },
    costs: {
      feesCents: orders.feesCents,
      productCostCents: orders.productCostCents,
      customCostsCents,
      taxesCents,
    },
    result: {
      profitCents,
      roasGross: div(orders.grossCents, spend.spendCents),
      roasNet: div(orders.netCents, spend.spendCents),
      roi: div(profitCents, spend.spendCents),
      roiTotal: div(profitCents, totalInvestmentCents),
      profitMargin: div(profitCents, orders.netCents),
      avgTicketCents: orders.approvedCount ? Math.round(orders.grossCents / orders.approvedCount) : null,
      cpaCents: orders.approvedCount ? Math.round(spend.spendCents / orders.approvedCount) : null,
      arpuCents: orders.approvedCount ? Math.round(orders.netCents / orders.approvedCount) : null,
      approvalRate: div(orders.approvedCount, approvalDenom),
      attributionRate: div(attributed, orders.approvedCount),
      checkoutConversionRate: div(orders.approvedCount, spend.initiateCheckouts),
    },
  };
}
