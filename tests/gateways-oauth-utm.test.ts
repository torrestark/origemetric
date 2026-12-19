import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { makeTestApp } from "./helpers.ts";
import { createApp, csvCell } from "../src/app.ts";
import { hmacBase64, hmacHex } from "../src/core/crypto.ts";
import { buildUtmUrl } from "../src/core/utm.ts";
import { processJobs } from "../src/jobs.ts";

const secret = "test-secret-for-local-tests-only";

test("multi-gateway webhooks: Hotmart Hottok, Kiwify HMAC, Stripe v1 anti-replay, Shopify Base64 HMAC e envelope genérico", async () => {
  const { repo, register } = await makeTestApp();
  const app = createApp(repo, { APP_SECRET: secret });
  const ana = await register("gateways@example.com");
  const auth = { Authorization: `Bearer ${ana.token}` };
  const dashId = ana.dashboard.id;
  const base = `/api/dashboards/${dashId}`;

  const callRaw = async (method: string, path: string, rawBody?: string, headers: Record<string, string> = {}) => {
    const res = await app(new Request(`https://tracker.local${path}`, {
      method,
      headers: { "Content-Type": "application/json", ...headers },
      body: rawBody,
    }));
    return { status: res.status, data: await res.json().catch(() => ({})) as any, headers: res.headers };
  };

  // Configura segredos criptografados para Hotmart, Kiwify, Stripe e Shopify
  for (const [gateway, gwSecret] of [
    ["hotmart", "hottok-secret-123"],
    ["kiwify", "kiwify-secret-456"],
    ["stripe", "whsec_stripe_789"],
    ["shopify", "shpss_shopify_000"],
  ]) {
    const r = await callRaw("POST", `${base}/webhooks`, JSON.stringify({ gateway, secret: gwSecret }), auth);
    assert.equal(r.status, 200);
    assert.ok(!JSON.stringify(r.data).includes(gwSecret), "webhook secret must never be returned");
  }

  // 1) Hotmart: rejeita Hottok errado, aceita Hottok válido sem precisar de x-api-token
  const hotmartBody = JSON.stringify({
    event: "PURCHASE_APPROVED",
    data: {
      purchase: {
        transaction: "HP100200300",
        order_date: 1766150000000,
        approved_date: 1766150060000,
        payment: { type: "PIX" },
        price: { value: 197.00, currency_value: "BRL" },
        origin: { sck: "vis-hotmart", xcod: "Camp Hotmart|501" },
      },
      buyer: { name: "Comprador Hotmart", email: "hotmart@example.com", checkout_phone: "11988887777" },
      product: { id: 99, name: "Curso Avançado" },
      commissions: [
        { source: "MARKETPLACE", value: 19.70 },
        { source: "PRODUCER", value: 177.30 },
      ],
    },
  });
  const hmBad = await callRaw("POST", `/api/webhooks/hotmart?dashboard_id=${dashId}`, hotmartBody, {
    "x-hotmart-hottok": "errado",
  });
  assert.equal(hmBad.status, 401);

  const hmOk = await callRaw("POST", `/api/webhooks/hotmart?dashboard_id=${dashId}`, hotmartBody, {
    "x-hotmart-hottok": "hottok-secret-123",
  });
  assert.equal(hmOk.status, 200);
  assert.equal(hmOk.data.action, "created");

  // 2) Kiwify: valida HMAC-SHA1 na query ?signature=
  const kiwifyBody = JSON.stringify({
    order_id: "KW-9001",
    order_status: "paid",
    payment_method: "credit_card",
    Customer: { full_name: "Cliente Kiwify", email: "kiwify@example.com", mobile: "+5511977776666" },
    Product: { product_id: "prod-kw", product_name: "Mentoria" },
    Commissions: { charge_amount: 29700, my_commission: 27000, currency: "BRL" },
    TrackingParameters: {
      utm_source: "facebook",
      utm_campaign: "Camp Kiwify|601",
      utm_medium: "Conj 1|602",
      utm_content: "Ad 1|603",
    },
  });
  const kwSig = await hmacHex("kiwify-secret-456", kiwifyBody, "SHA-1");
  const kwOk = await callRaw("POST", `/api/webhooks/kiwify?dashboard_id=${dashId}&signature=${kwSig}`, kiwifyBody);
  assert.equal(kwOk.status, 200);

  // 3) Stripe: valida t=...,v1=... e rejeita timestamp expirado (anti-replay)
  const stripeBody = JSON.stringify({
    type: "checkout.session.completed",
    created: 1766150100,
    data: {
      object: {
        id: "cs_live_123",
        payment_intent: "pi_live_999",
        amount_total: 14900,
        currency: "brl",
        payment_status: "paid",
        customer_details: { email: "stripe@example.com", name: "Stripe Buyer" },
        metadata: {
          utm_source: "google",
          utm_campaign: "Search Brand|701",
          utm_medium: "Exact|702",
          utm_content: "RSA1|703",
        },
      },
    },
  });
  const oldTs = Math.floor(Date.now() / 1000) - 900;
  const oldSig = await hmacHex("whsec_stripe_789", `${oldTs}.${stripeBody}`, "SHA-256");
  const stReplay = await callRaw("POST", `/api/webhooks/stripe?dashboard_id=${dashId}`, stripeBody, {
    "stripe-signature": `t=${oldTs},v1=${oldSig}`,
  });
  assert.equal(stReplay.status, 401);

  const nowTs = Math.floor(Date.now() / 1000);
  const validStripeSig = await hmacHex("whsec_stripe_789", `${nowTs}.${stripeBody}`, "SHA-256");
  const stOk = await callRaw("POST", `/api/webhooks/stripe?dashboard_id=${dashId}`, stripeBody, {
    "stripe-signature": `t=${nowTs},v1=${validStripeSig}`,
  });
  assert.equal(stOk.status, 200);

  // 4) Shopify: valida X-Shopify-Hmac-Sha256 (Base64) e extrai UTMs de landing_site
  const shopifyBody = JSON.stringify({
    id: 88776655,
    financial_status: "paid",
    total_price: "129.90",
    currency: "BRL",
    email: "shopify@example.com",
    landing_site: "/produtos/kit?utm_source=tiktok&utm_campaign=TikTok%20Viral%7C801&utm_content=Video01%7C803",
    line_items: [{ product_id: 10, title: "Kit Completo", quantity: 1, price: "129.90" }],
  });
  const shopSig = await hmacBase64("shpss_shopify_000", shopifyBody, "SHA-256");
  const shOk = await callRaw("POST", `/api/webhooks/shopify?dashboard_id=${dashId}`, shopifyBody, {
    "x-shopify-hmac-sha256": shopSig,
    "x-shopify-topic": "orders/paid",
  });
  assert.equal(shOk.status, 200);

  // 5) Envelope genérico (examples/10-webhook-generico-gateway.json)
  const tkRes = await callRaw("POST", `${base}/api-tokens`, JSON.stringify({ name: "Generic" }), auth);
  const ex10 = readFileSync("examples/10-webhook-generico-gateway.json", "utf8");
  const genOk = await callRaw("POST", "/api/ingest/orders", ex10, { "x-api-token": tkRes.data.token });
  assert.equal(genOk.status, 200);

  // Confere os 5 pedidos, filtros por plataforma/campanha e exportação CSV
  const allOrders = await callRaw("GET", `${base}/orders`, undefined, auth);
  assert.equal(allOrders.data.orders.length, 5);

  const onlyStripe = await callRaw("GET", `${base}/orders?platform=stripe`, undefined, auth);
  assert.equal(onlyStripe.data.orders.length, 1);
  assert.equal(onlyStripe.data.orders[0].campaign_name, "Search Brand");

  const csvRes = await app(new Request(`https://tracker.local${base}/export/orders.csv`, { headers: auth }));
  assert.equal(csvRes.status, 200);
  const csvText = await csvRes.text();
  assert.ok(csvText.includes("HP100200300") && csvText.includes("KW-9001") && csvText.includes("pi_live_999"));
  assert.ok(!csvText.includes("hotmart@example.com"), "CSV must mask buyer PII");
});

test("Meta OAuth 2.0 oficial + descoberta e seleção de contas + headers complexos business-use-case", async () => {
  const { repo, register } = await makeTestApp();
  let oauthCalls = 0;
  const mockMetaFetch = (async (input: any, init?: any) => {
    const u = String(input);
    if (u.includes("/oauth/access_token")) {
      oauthCalls++;
      return Response.json({
        access_token: oauthCalls === 1 ? "short-lived-token" : "long-lived-meta-token",
        expires_in: 5184000,
      });
    }
    if (u.includes("/me?fields=id,name")) {
      assert.equal(init?.headers?.Authorization, "Bearer long-lived-meta-token");
      return Response.json({ id: "90001", name: "Gestor Tráfego" });
    }
    if (u.includes("/me/adaccounts")) {
      return Response.json({
        data: [
          { id: "act_101010", account_id: "101010", name: "Conta Escala 01", currency: "BRL", account_status: 1, business: { name: "BM 01" } },
          { id: "act_202020", account_id: "202020", name: "Conta Reserva 02", currency: "USD", account_status: 1 },
        ],
      });
    }
    if (u.includes("/act_101010/insights")) {
      return new Response(JSON.stringify({
        data: [{
          date_start: new Date().toISOString().slice(0, 10),
          campaign_id: "555", campaign_name: "Campanha OAuth",
          adset_id: "666", adset_name: "Conjunto OAuth",
          ad_id: "777", ad_name: "Anuncio OAuth",
          spend: "89.50", impressions: "4000", clicks: "120",
        }],
      }), {
        status: 200,
        headers: {
          "Content-Type": "application/json",
          "x-business-use-case-usage": JSON.stringify({ "101010": [{ call_count: 15, total_cputime: 10, total_time: 12 }] }),
        },
      });
    }
    return Response.json({ error: { message: "unexpected url " + u } }, { status: 500 });
  }) as typeof fetch;

  const env = {
    APP_SECRET: secret,
    META_APP_ID: "1234567890",
    META_APP_SECRET: "meta-app-secret-test",
    META_REDIRECT_URI: "https://tracker.local/api/meta/oauth/callback",
    META_FETCH: mockMetaFetch,
  };
  const app = createApp(repo, env);
  const ana = await register("oauth@example.com");
  const auth = { Authorization: `Bearer ${ana.token}` };
  const base = `/api/dashboards/${ana.dashboard.id}`;

  // 1) Inicia OAuth oficial
  const startRes = await app(new Request(`https://tracker.local${base}/meta/oauth/start`, { method: "POST", headers: auth }));
  assert.equal(startRes.status, 200);
  const startData: any = await startRes.json();
  const authUrl = new URL(startData.authorize_url);
  assert.equal(authUrl.origin, "https://www.facebook.com");
  const stateParam = authUrl.searchParams.get("state")!;
  assert.ok(stateParam.length >= 32);

  // 2) Callback com state inválido falha; com state válido descobre contas e cifra token
  const badCb = await app(new Request("https://tracker.local/api/meta/oauth/callback?state=invalid&code=abc&format=json",{headers:auth}));
  assert.equal(badCb.status, 400);

  const okCb = await app(new Request(`https://tracker.local/api/meta/oauth/callback?state=${stateParam}&code=auth_code_123&format=json`,{headers:auth}));
  assert.equal(okCb.status, 200);
  const cbData: any = await okCb.json();
  assert.equal(cbData.discovered_accounts.length, 2);
  assert.ok(!JSON.stringify(cbData).includes("long-lived-meta-token"));

  // Replay do mesmo state deve falhar (single-use anti-CSRF)
  const replayCb = await app(new Request(`https://tracker.local/api/meta/oauth/callback?state=${stateParam}&code=auth_code_123&format=json`,{headers:auth}));
  assert.equal(replayCb.status, 400);

  // 3) Seleciona apenas act_101010 e executa sincronização
  const selRes = await app(new Request(`https://tracker.local${base}/meta/select-accounts`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...auth },
    body: JSON.stringify({ account_ids: ["act_101010"] }),
  }));
  assert.equal(selRes.status, 200);
  const selData: any = await selRes.json();
  assert.equal(selData.ad_accounts.length, 1);

  const syncRes = await app(new Request(`https://tracker.local${base}/ad-accounts/${selData.ad_accounts[0].id}/meta-sync`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...auth },
    body: "{}",
  }));
  assert.equal(syncRes.status, 200);
  await processJobs(repo, env, 5);

  const summaryRes = await app(new Request(`https://tracker.local${base}/summary`, { headers: auth }));
  const summary: any = await summaryRes.json();
  assert.equal(summary.ads.spendCents, 8950);
  assert.equal(summary.ads.clicks, 120);
  assert.equal(summary.ads.ctr, 0.03);
});

test("atribuição multi-modelo (last_touch, first_touch, linear), identity stitch, gerador UTM e CSV injection guard", async () => {
  assert.equal(csvCell("=CMD|' /C calc'!A0"), "'=CMD|' /C calc'!A0");
  assert.equal(csvCell("-1500"), "-1500");
  const built = buildUtmUrl("https://oferta.exemplo.com/vsl?ref=1", {
    utm_source: "facebook",
    utm_campaign: "{{campaign.name}}|{{campaign.id}}",
  });
  assert.equal(built, "https://oferta.exemplo.com/vsl?ref=1&utm_source=facebook&utm_campaign={{campaign.name}}|{{campaign.id}}");

  const { call, register } = await makeTestApp();
  const ana = await register("models@example.com");
  const auth = { Authorization: `Bearer ${ana.token}` };
  const dashId = ana.dashboard.id;
  const base = `/api/dashboards/${dashId}`;

  const t1 = new Date(Date.now() - 7200_000).toISOString();
  const t2 = new Date(Date.now() - 1800_000).toISOString();

  // Toque 1: Campanha Descoberta | Toque 2: Campanha Remarketing + identify com consentimento
  await call("POST", "/api/collect", {
    public_key: ana.dashboard.public_key,
    visitor_id: "vis-multi",
    occurred_at: t1,
    tracking: { utm_source: "facebook", utm_campaign: "Camp Descoberta|10", utm_medium: "Conj A|11", utm_content: "Ad A|12" },
    event_name: "PageView",
    event_id: "ev-m1",
  });
  await call("POST", "/api/collect", {
    public_key: ana.dashboard.public_key,
    visitor_id: "vis-multi",
    occurred_at: t2,
    tracking: { utm_source: "facebook", utm_campaign: "Camp Remarketing|20", utm_medium: "Conj B|21", utm_content: "Ad B|22" },
    identify: { email: "comprador-stitch@example.com", consent: true },
    event_name: "Lead",
    event_id: "ev-m2",
  });

  // Pedido chega SEM UTM e SEM visitor_id, apenas com o mesmo e-mail -> atribuído via identity_stitch!
  const tk = (await call("POST", `${base}/api-tokens`, { name: "Checkout" }, auth)).data.token;
  await call("POST", "/api/ingest/orders", {
    order_id: "ORD-MULTI-1",
    status: "approved",
    amount_cents: 10000,
    customer: { email: "comprador-stitch@example.com" },
    created_at: new Date().toISOString(),
  }, { "x-api-token": tk });

  const orders = (await call("GET", `${base}/orders`, undefined, auth)).data.orders;
  assert.equal(orders[0].attribution_source, "identity_stitch");
  assert.equal(orders[0].campaign_name, "Camp Remarketing");

  const lastSummary = (await call("GET", `${base}/summary?model=last_touch`, undefined, auth)).data;
  const firstSummary = (await call("GET", `${base}/summary?model=first_touch`, undefined, auth)).data;
  const linearSummary = (await call("GET", `${base}/summary?model=linear`, undefined, auth)).data;

  assert.equal(lastSummary.breakdown[0].campaign_name, "Camp Remarketing");
  assert.equal(lastSummary.breakdown[0].net_cents, 10000);

  assert.equal(firstSummary.breakdown[0].campaign_name, "Camp Descoberta");
  assert.equal(firstSummary.breakdown[0].net_cents, 10000);

  assert.equal(linearSummary.breakdown.length, 2);
  const sumLinear = linearSummary.breakdown.reduce((acc: number, r: any) => acc + r.net_cents, 0);
  assert.equal(sumLinear, 10000);

  // Inspetor de atribuição retorna histórico e toques da jornada
  const detail = await call("GET", `${base}/orders/${orders[0].id}`, undefined, auth);
  assert.equal(detail.status, 200);
  assert.equal(detail.data.touches.length, 2);
});

test("tracker.js: modo estrito de consentimento LGPD (data-consent-required) bloqueia storage/rede até grantConsent e limpa em revokeConsent", async () => {
  const storage = new Map<string, string>();
  const requests: any[] = [];
  const context: any = {
    URL, URLSearchParams, Date, Math, Promise, crypto,
    navigator: { userAgent: "TestAgent/1.0" },
    location: {
      href: "https://shop.example/?utm_source=facebook&utm_campaign=LGPD|1&fbclid=IwAR123",
      origin: "https://shop.example",
      pathname: "/",
      search: "?utm_source=facebook&utm_campaign=LGPD|1&fbclid=IwAR123",
    },
    localStorage: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => storage.set(k, v),
      removeItem: (k: string) => storage.delete(k),
    },
    window: {},
    document: {
      cookie: "",
      currentScript: {
        src: "https://tracker.example/tracker.js",
        getAttribute: (k: string) => ({ "data-public-key": "pk_lgpd" }[k] ?? null),
        hasAttribute: (k: string) => k === "data-consent-required",
      },
      querySelectorAll: () => [],
      readyState: "complete",
      referrer: "",
      addEventListener: () => {},
    },
    fetch: async (_url: any, init: any) => {
      requests.push(JSON.parse(init.body));
      return Response.json({ ok: true });
    },
  };

  vm.runInNewContext(readFileSync("public/tracker.js", "utf8"), context);
  assert.equal(requests.length, 0, "no tracking request before consent");
  assert.equal(storage.size, 0, "no localStorage persistence before consent");

  await context.window.Tracker.grantConsent();
  assert.equal(requests.length, 1, "PageView sent after consent granted");
  assert.match(requests[0].tracking.fbc, /^fb\.1\.\d+\.IwAR123$/, "fbc synthesized from fbclid");
  assert.ok(storage.has("tracker_attribution_v2:pk_lgpd"));

  context.window.Tracker.revokeConsent();
  assert.equal(storage.size, 0, "all tracker storage wiped on revokeConsent");
});
