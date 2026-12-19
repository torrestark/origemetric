import { test } from "node:test";
import assert from "node:assert/strict";
import { makeTestApp } from "./helpers.ts";

const salePayload = (over: Record<string, unknown> = {}) => ({
  orderId: "PED-1001", platform: "GatewayX", paymentMethod: "pix", status: "waiting_payment",
  createdAt: "2026-12-19 12:00:00",
  customer: { name: "Cliente Exemplo", email: "cliente@example.com", phone: "+55 11 99999-0000" },
  products: [{ id: "sku-1", name: "Produto Exemplo", quantity: 1, priceInCents: 11900 }],
  trackingParameters: {
    utm_source: "facebook", utm_campaign: "Campanha Natal|120252579109600122",
    utm_medium: "Conjunto Amplo|120252579109610122", utm_content: "Anuncio A06|120252579109640122",
    utm_term: "feed", visitor_id: "vis-1",
  },
  commission: { totalPriceInCents: 11900, gatewayFeeInCents: 119, userCommissionInCents: 11781, currency: "BRL" },
  ...over,
});

test("webhook de vendas: pendente -> aprovada, idempotência, reembolso e transição inválida", async () => {
  const { call, register } = await makeTestApp();
  const ana = await register();
  const auth = { Authorization: `Bearer ${ana.token}` };
  const dashId = ana.dashboard.id;

  const noToken = await call("POST", "/api/ingest/orders", salePayload());
  assert.equal(noToken.status, 401);

  const tokenRes = await call("POST", `/api/dashboards/${dashId}/api-tokens`, { name: "gw" }, auth);
  const hook = { "x-api-token": tokenRes.data.token };

  const testSale = await call("POST", "/api/ingest/orders", salePayload({ isTest: true }), hook);
  assert.deepEqual([testSale.data.test, testSale.data.saved], [true, false]);

  const pending = await call("POST", "/api/ingest/orders", salePayload(), hook);
  assert.equal(pending.data.action, "created");
  const approved = await call("POST", "/api/ingest/orders",
    salePayload({ status: "paid", approvedDate: "2026-12-19 12:05:00" }), hook);
  assert.equal(approved.data.action, "status_changed");
  const again = await call("POST", "/api/ingest/orders", salePayload({ status: "paid" }), hook);
  assert.equal(again.data.action, "updated_idempotent");

  let summary = (await call("GET", `/api/dashboards/${dashId}/summary?from=2026-12-19&to=2026-12-19`, undefined, auth)).data;
  assert.equal(summary.orders.approved, 1);
  assert.equal(summary.revenue.grossCents, 11900);
  assert.equal(summary.revenue.netCents, 11781);
  assert.equal(summary.breakdown[0].campaign_name, "Campanha Natal");
  assert.equal(summary.breakdown[0].campaign_external_id, "120252579109600122");
  assert.equal(summary.breakdown[0].ad_name, "Anuncio A06");

  // E-mail mascarado na listagem; nunca o endereço completo.
  const orders = (await call("GET", `/api/dashboards/${dashId}/orders`, undefined, auth)).data.orders;
  assert.equal(orders[0].customer_email_masked, "cl***@example.com");

  const refund = await call("POST", "/api/ingest/orders", salePayload({ status: "refunded" }), hook);
  assert.equal(refund.data.action, "status_changed");
  const invalid = await call("POST", "/api/ingest/orders", salePayload({ status: "paid" }), hook);
  assert.match(invalid.data.action, /ignored_invalid_transition/);
  summary = (await call("GET", `/api/dashboards/${dashId}/summary?from=2026-12-19&to=2026-12-19`, undefined, auth)).data;
  assert.equal(summary.orders.approved, 0);
  assert.equal(summary.orders.refunded, 1);
  assert.equal(summary.revenue.refundedCents, 11900);
});

test("atribuição pelo último toque do visitante quando a venda vem sem UTM", async () => {
  const { call, register } = await makeTestApp();
  const ana = await register();
  const auth = { Authorization: `Bearer ${ana.token}` };
  const dashId = ana.dashboard.id;

  const collect = await call("POST", "/api/collect", {
    public_key: ana.dashboard.public_key, visitor_id: "vis-9",
    occurred_at: new Date(Date.now() - 3600_000).toISOString(),
    url: "https://loja.example.com/produto?utm_source=facebook&utm_campaign=Camp%20X%7C999&utm_medium=Conj%7C888&utm_content=Ad%7C777",
    tracking: { utm_source: "facebook", utm_campaign: "Camp X|999", utm_medium: "Conj|888", utm_content: "Ad|777" },
    event_name: "PageView", event_id: "evt-1",
  });
  assert.equal(collect.status, 200);
  // Mesmo event_id de novo: deduplicado.
  const dupEvent = await call("POST", "/api/collect", {
    public_key: ana.dashboard.public_key, visitor_id: "vis-9",
    tracking: { utm_source: "facebook" }, event_name: "PageView", event_id: "evt-1",
  });
  assert.equal(dupEvent.data.deduplicated, true);

  const tokenRes = await call("POST", `/api/dashboards/${dashId}/api-tokens`, { name: "gw" }, auth);
  const hook = { "x-api-token": tokenRes.data.token };
  await call("POST", "/api/ingest/orders", {
    order_id: "PED-2002", status: "approved", amount_cents: 8900, visitor_id: "vis-9",
    created_at: new Date().toISOString(),
  }, hook);
  const orders = (await call("GET", `/api/dashboards/${dashId}/orders`, undefined, auth)).data.orders;
  assert.equal(orders[0].campaign_name, "Camp X");
  assert.equal(orders[0].attribution_source, "visitor_touch");

  const badKey = await call("POST", "/api/collect", { public_key: "pk_invalida", visitor_id: "x" });
  assert.equal(badKey.status, 401);
});
