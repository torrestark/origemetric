import { test } from "node:test";
import assert from "node:assert/strict";
import { makeTestApp } from "./helpers.ts";
import { summarize } from "../src/core/metrics.ts";
import { MetaClient, MetaApiError } from "../src/meta/client.ts";
import { toPostgresPlaceholders } from "../src/db/executor.ts";

test("cálculos CPA/ROAS/ROI/lucro e divisão por zero", () => {
  const s = summarize(
    { approvedCount: 10, pendingCount: 5, refundedCount: 1, chargebackCount: 0,
      grossCents: 119000, netCents: 110000, pendingNetCents: 50000,
      refundedCents: 11900, chargebackCents: 0, productCostCents: 20000, feesCents: 9000 },
    { spendCents: 40000, impressions: 100000, clicks: 2000, pageViews: 1500, initiateCheckouts: 300, leads: 0 },
    5000, 0);
  assert.equal(s.result.profitCents, 45000);
  assert.equal(s.result.roasNet, 2.75);
  assert.equal(s.result.cpaCents, 4000);
  assert.equal(s.result.avgTicketCents, 11900);
  assert.equal(s.ads.ctr, 0.02);

  const zero = summarize(
    { approvedCount: 0, pendingCount: 0, refundedCount: 0, chargebackCount: 0,
      grossCents: 0, netCents: 0, pendingNetCents: 0, refundedCents: 0,
      chargebackCents: 0, productCostCents: 0, feesCents: 0 },
    { spendCents: 0, impressions: 0, clicks: 0, pageViews: 0, initiateCheckouts: 0, leads: 0 });
  assert.equal(zero.result.roasNet, null);
  assert.equal(zero.result.cpaCents, null);
});

test("gasto manual + summary por campanha e uso/limites", async () => {
  const { call, register } = await makeTestApp();
  const ana = await register();
  const auth = { Authorization: `Bearer ${ana.token}` };
  const dashId = ana.dashboard.id;
  const today = new Date().toISOString().slice(0, 10);

  const spend = await call("POST", `/api/dashboards/${dashId}/spend`, { rows: [{
    platform: "meta", date: today, campaign_external_id: "111", campaign_name: "Campanha Natal",
    adset_external_id: "222", adset_name: "Conjunto Amplo", ad_external_id: "333", ad_name: "Anuncio A06",
    spend_cents: 10000, impressions: 5000, clicks: 150,
  }] }, auth);
  assert.equal(spend.data.saved, 1);
  // Reimportar o mesmo dia atualiza (não duplica gasto).
  await call("POST", `/api/dashboards/${dashId}/spend`, { rows: [{
    platform: "meta", date: today, campaign_external_id: "111", adset_external_id: "222",
    ad_external_id: "333", spend_cents: 12000, impressions: 6000, clicks: 180,
  }] }, auth);
  const summary = (await call("GET", `/api/dashboards/${dashId}/summary`, undefined, auth)).data;
  assert.equal(summary.ads.spendCents, 12000);
  assert.equal(summary.breakdown[0].spend_cents, 12000);

  const usage = (await call("GET", `/api/dashboards/${dashId}/usage`, undefined, auth)).data;
  assert.ok(usage.free_limits_reference.worker_requests_day > 0);
  assert.match(usage.note, /estimad/);
});

test("cliente Meta com transporte injetado (mock de teste, sem conta real)", async () => {
  const calls: Array<{ url: string; init: any }> = [];
  const fetchMock = async (url: string, init: any = {}) => {
    calls.push({ url: String(url), init });
    if (String(url).includes("/insights")) {
      return new Response(JSON.stringify({ data: [{
        campaign_id: "111", campaign_name: "Campanha Natal", adset_id: "222", adset_name: "Conjunto",
        ad_id: "333", ad_name: "Anuncio", spend: "123.45", impressions: "1000", clicks: "50",
        date_start: "2026-12-19", actions: [{ action_type: "landing_page_view", value: "40" }],
      }] }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response(JSON.stringify({ events_received: 1 }), { status: 200 });
  };
  const client = new MetaClient({ accessToken: "token-de-teste", fetchImpl: fetchMock as any });
  const rows = await client.adInsights("999888", "2026-12-19", "2026-12-19");
  assert.equal(rows.length, 1);
  assert.match(calls[0].url, /act_999888\/insights/);
  const spend = MetaClient.insightToSpend(rows[0]);
  assert.equal(spend.spendCents, 12345);
  assert.equal(spend.pageViews, 40);

  await client.sendCapiEvent("123456", {
    eventName: "Purchase", eventId: "evt-purchase-1", eventTime: 1766000000,
    valueCents: 11900, currency: "BRL", email: "Cliente@Example.com", phone: "+55 11 99999-0000",
  });
  const capiBody = JSON.parse(calls[1].init.body);
  assert.equal(capiBody.data[0].event_id, "evt-purchase-1");
  assert.equal(capiBody.data[0].custom_data.value, 119);
  assert.match(capiBody.data[0].user_data.em[0], /^[a-f0-9]{64}$/);
  assert.ok(!JSON.stringify(capiBody).includes("Cliente@Example.com"));

  const failing = new MetaClient({
    accessToken: "x",
    fetchImpl: (async () => new Response(
      JSON.stringify({ error: { message: "Invalid OAuth access token", code: 190 } }), { status: 401 })) as any,
  });
  await assert.rejects(() => failing.adInsights("1", "2026-12-19", "2026-12-19"),
    (e: any) => e instanceof MetaApiError && e.code === 190);
});

test("conversão de placeholders Postgres", () => {
  assert.equal(
    toPostgresPlaceholders("SELECT * FROM t WHERE a = ? AND b = '?' AND c = ?"),
    "SELECT * FROM t WHERE a = $1 AND b = '?' AND c = $2");
});
