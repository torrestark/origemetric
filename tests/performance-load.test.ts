import { test } from "node:test";
import assert from "node:assert/strict";
import { makeTestApp } from "./helpers.ts";
import { createApp } from "../src/app.ts";

test("desempenho e resiliência sob rajada: 120 webhooks concorrentes com 20% duplicados + 100 eventos coletor + consulta analítica", async () => {
  const { repo, register } = await makeTestApp();
  const app = createApp(repo, {
    APP_SECRET: "perf-test-secret",
    RATE_LIMITS: { collectMax: 2000, webhookMax: 2000 },
  });
  const ana = await register("perf@example.com");
  const auth = { Authorization: `Bearer ${ana.token}` };
  const dashId = ana.dashboard.id;
  const base = `/api/dashboards/${dashId}`;

  const tkRes = await app(new Request(`http://perf.local${base}/api-tokens`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...auth },
    body: JSON.stringify({ name: "Perf Hook" }),
  }));
  const apiToken = ((await tkRes.json()) as any).token;

  // 1) Rajada do coletor: 100 eventos (20 requisições em lote de 5 eventos cada)
  const collectTimes: number[] = [];
  for (let i = 0; i < 20; i++) {
    const t0 = performance.now();
    const res = await app(new Request("http://perf.local/api/collect", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        public_key: ana.dashboard.public_key,
        visitor_id: `vis-perf-${i}`,
        tracking: {
          utm_source: "facebook",
          utm_campaign: `Camp Perf ${i % 5}|${1000 + (i % 5)}`,
          utm_medium: `Adset ${i % 10}|${2000 + (i % 10)}`,
          utm_content: `Ad ${i % 20}|${3000 + (i % 20)}`,
        },
        events: Array.from({ length: 5 }, (_, k) => ({
          event_name: k === 0 ? "PageView" : "InitiateCheckout",
          event_id: `perf-ev-${i}-${k}`,
        })),
      }),
    }));
    assert.equal(res.status, 200);
    collectTimes.push(performance.now() - t0);
  }

  // 2) Rajada de 120 webhooks (100 pedidos únicos + 20 reenvios duplicados)
  const whTimes: number[] = [];
  const totalUnique = 100;
  const payloads = Array.from({ length: 120 }, (_, idx) => {
    const orderNum = idx < totalUnique ? idx : (idx - totalUnique);
    return {
      order_id: `PERF-ORD-${orderNum}`,
      status: "approved",
      amount_cents: 9700 + (orderNum % 10) * 100,
      visitor_id: `vis-perf-${orderNum % 20}`,
      created_at: new Date().toISOString(),
    };
  });

  for (let batch = 0; batch < 12; batch++) {
    const slice = payloads.slice(batch * 10, (batch + 1) * 10);
    await Promise.all(slice.map(async (p) => {
      const t0 = performance.now();
      const r = await app(new Request("http://perf.local/api/ingest/orders", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-api-token": apiToken },
        body: JSON.stringify(p),
      }));
      assert.equal(r.status, 200);
      whTimes.push(performance.now() - t0);
    }));
  }

  // 3) Consulta analítica completa (/summary + breakdown + daily)
  const sumT0 = performance.now();
  const sumRes = await app(new Request(`http://perf.local${base}/summary`, { headers: auth }));
  const summaryMs = performance.now() - sumT0;
  assert.equal(sumRes.status, 200);
  const summary: any = await sumRes.json();

  // Zero duplicidade e zero perda: exatamente 100 vendas aprovadas e 100% atribuídas!
  assert.equal(summary.orders.approved, totalUnique);
  assert.equal(summary.orders.attributedApproved, totalUnique);
  assert.equal(summary.ads.pageViews, 20);
  assert.equal(summary.ads.initiateCheckouts, 80);

  whTimes.sort((a, b) => a - b);
  collectTimes.sort((a, b) => a - b);
  const whP95 = whTimes[Math.floor(whTimes.length * 0.95)];
  const colP95 = collectTimes[Math.floor(collectTimes.length * 0.95)];
  assert.ok(whP95 < 250, `webhook local p95 too slow: ${whP95}ms`);
  assert.ok(colP95 < 250, `collector batch local p95 too slow: ${colP95}ms`);
  assert.ok(summaryMs < 300, `summary query too slow: ${summaryMs}ms`);
});
