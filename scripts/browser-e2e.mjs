import { chromium } from "@playwright/test";
import { createServer } from "node:http";
import { writeFile, mkdir } from "node:fs/promises";

await mkdir("work", { recursive: true });
await mkdir("docs/screenshots", { recursive: true });
await mkdir("docs/validation", { recursive: true });

const base = process.env.E2E_BASE_URL || "http://127.0.0.1:8792";
const channel=process.env.E2E_BROWSER_CHANNEL || (process.platform==="win32" ? "msedge" : undefined);
if(!["localhost","127.0.0.1"].includes(new URL(base).hostname))throw new Error("Fixture E2E is restricted to localhost");
const browser = await chromium.launch({ ...(channel ? {channel} : {}), headless: true });
const context = await browser.newContext({ viewport: { width: 1400, height: 900 } });
const page = await context.newPage();
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));

const results = {
  version: "0.4.1",
  runtime: process.env.E2E_RUNTIME_LABEL || "Wrangler local Worker + D1 + Queues",
  checks: [],
  screenshots: [],
  performance: {},
};

const check = (value, message) => {
  if (!value) throw new Error("E2E check failed: " + message);
  results.checks.push(message);
};

async function snap(name, fullPage = false) {
  const path = `docs/screenshots/${name}`;
  await page.screenshot({ path, fullPage });
  results.screenshots.push(path);
}

try {
  // 1. Registro e verificação de sessão segura via Cookie HttpOnly (zero token em localStorage)
  await page.goto(base);
  await page.locator("#tab-register").click();
  await page.locator("#auth-form [name=name]").fill("Operação Demo E2E");
  await page.locator("#auth-form [name=account_name]").fill("Equipe E2E Open Source");
  const testEmail = `e2e-${Date.now()}@example.com`;
  await page.locator("#auth-form [name=email]").fill(testEmail);
  await page.locator("#auth-form [name=password]").fill("Local-test-password-123");
  await snap("00-auth-register.png");
  await page.locator("#auth-submit").click();
  await page.locator("#app-view").waitFor({ state: "visible" });
  await page.locator("#kpis .kpi").first().waitFor();

  check((await page.locator("#kpis .kpi").count()) >= 10, "Registration and full 10-card KPI grid render");
  const lsToken = await page.evaluate(() => localStorage.getItem("tracker_session"));
  const jsReadableCookie = await page.evaluate(() => document.cookie);
  check(lsToken === null && !jsReadableCookie.includes("trk_session"), "Session uses HttpOnly cookie invisible to JavaScript/XSS");

  // Chamada autenticada pelo próprio contexto de cookies do navegador
  const me = await page.evaluate(async () => {
    const r = await fetch("/api/me", { credentials: "same-origin" });
    return r.json();
  });
  const dash = me.dashboards[0];
  check(Boolean(dash?.id && dash?.public_key), "Authenticated /api/me via HttpOnly cookie");

  // 2. Configurar origens CORS e gerar token de webhook na aba Integrações
  await page.locator('.nav-tab[data-view="integrations"]').click();
  await page.locator("#view-integrations").waitFor({ state: "visible" });
  await page.locator("#integrations-form [name=origins]").fill("http://127.0.0.1:8793");
  await page.locator("#integrations-form button[type=submit]").click();
  await page.getByText("Configuração salva.", { exact: true }).waitFor();
  check(true, "Integration origins saved through browser UI");

  // Testar botão interativo de validação de webhook (isTest=true)
  await page.locator("#webhook-gateway-select").selectOption("hotmart");
  await page.locator("#btn-test-webhook").click();
  await page.locator("#webhook-msg").filter({ hasText: "OK" }).waitFor();
  check(true, "Interactive Hotmart webhook validation (isTest=true) succeeded");

  await page.locator("#new-token-name").fill("Checkout Principal");
  await page.locator("#create-token").click();
  await page.locator("#new-token").waitFor({ state: "visible" });
  const webhookToken = (await page.locator("#new-token").textContent()).split("\n")[0].trim();
  await page.locator("#new-token").evaluate((el) => { el.textContent = "tk_*** [ocultado na captura]"; });
  await snap("06-integrations-webhooks-oauth.png");

  // 3. Simular landing page em outra origem (porta 8793) carregando tracker.js real
  const server = createServer((_req, res) => {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(`<!doctype html><html><body>
      <a id="checkout" href="http://127.0.0.1:8794/pay?coupon=VIP10">Ir para Checkout</a>
      <a id="external" href="https://example.com/">Link Externo</a>
      <script src="${base}/tracker.js" data-public-key="${dash.public_key}" data-checkout-origins="http://127.0.0.1:8794"></script>
    </body></html>`);
  });
  await new Promise((r) => server.listen(8793, "127.0.0.1", r));

  let visitor = "";
  try {
    const landing = await browser.newPage();
    const collected = landing.waitForResponse(
      (r) => r.url().startsWith(base + "/api/collect") && r.request().method() === "POST",
    );
    await landing.goto(
      "http://127.0.0.1:8793/?utm_source=facebook&utm_campaign=Escala%20Q4%7C111&utm_medium=Conjunto%20Lookalike%7C222&utm_content=Video%20Hook%2001%7C333&fbclid=IwAR_TEST_999",
    );
    check((await collected).status() === 200, "Cross-origin tracker.js preflight and POST /api/collect succeed");
    check((await landing.locator("#external").getAttribute("href")) === "https://example.com/", "Unrelated external link receives zero tracking identifiers");
    const checkoutHref = await landing.locator("#checkout").getAttribute("href");
    const checkoutUrl = new URL(checkoutHref);
    check(
      checkoutUrl.searchParams.get("utm_campaign") === "Escala Q4|111" &&
      checkoutUrl.searchParams.get("coupon") === "VIP10",
      "Checkout URL receives UTMs while preserving existing query params",
    );
    visitor = await landing.evaluate(() => window.Tracker.visitorId);
    const ctx = await landing.evaluate(() => window.Tracker.getConversionContext());
    check(Boolean(ctx.fbc && ctx.fbc.includes("IwAR_TEST_999")), "tracker.js synthesizes Meta fbc from fbclid");
    await landing.close();
  } finally {
    await new Promise((r) => server.close(r));
  }

  // 4. Ingerir pedidos (aprovado, pendente e reembolsado) + gasto de anúncio
  const today = new Date().toISOString().slice(0, 10);
  const ordersToIngest = [
    { order_id: "ORD-1001", platform: "kiwify", status: "approved", amount_cents: 29700, net_cents: 27100, visitor_id: visitor, customer: { name: "Cliente Um", email: "cliente1@example.com" } },
    { order_id: "ORD-1002", platform: "hotmart", status: "approved", amount_cents: 19700, net_cents: 17900, utm_source: "facebook", utm_campaign: "Escala Q4|111", utm_medium: "Conjunto Lookalike|222", utm_content: "Video Hook 01|333", customer: { name: "Cliente Dois", email: "cliente2@example.com" } },
    { order_id: "ORD-1003", platform: "kirvano", status: "pending", amount_cents: 14700, net_cents: 13800, visitor_id: visitor },
  ];
  for (const ord of ordersToIngest) {
    const r = await fetch(base + "/api/ingest/orders", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-api-token": webhookToken },
      body: JSON.stringify(ord),
    });
    check(r.status === 200, `Ingested order ${ord.order_id} (${ord.status})`);
  }

  // Registrar investimento pela aba Campanhas
  await page.locator('.nav-tab[data-view="campaigns"]').click();
  await page.locator("#btn-toggle-spend-form").click();
  await page.locator('#manual-spend-form [name="date"]').fill(today);
  await page.locator('#manual-spend-form [name="campaign_name"]').fill("Escala Q4");
  await page.locator('#manual-spend-form [name="campaign_external_id"]').fill("111");
  await page.locator('#manual-spend-form [name="adset_name"]').fill("Conjunto Lookalike");
  await page.locator('#manual-spend-form [name="ad_name"]').fill("Video Hook 01");
  await page.locator('#manual-spend-form [name="spend_cents"]').fill("12500");
  await page.locator('#manual-spend-form [name="impressions"]').fill("8400");
  await page.locator('#manual-spend-form [name="clicks"]').fill("252");
  await page.locator('#manual-spend-form button[type="submit"]').click();
  await page.locator("#manual-spend-msg").filter({ hasText: "Investimento registrado." }).waitFor();
  await page.locator("#btn-toggle-spend-form").click();
  await snap("03-campaigns-attribution.png");

  // 5. Capturar Visão Geral em Português e Inglês
  await page.locator('.nav-tab[data-view="overview"]').click();
  await page.locator("#refresh").click();
  await page.locator("#daily-chart svg").waitFor();
  await snap("01-overview-pt.png");
  await page.screenshot({ path: "docs/validation/dashboard-local-test.png", fullPage: true });

  await page.locator("#lang-en").click();
  check((await page.locator('[data-i18n="navOverview"]').textContent()) === "Overview", "Bilingual switch to English works");
  await snap("02-overview-en.png");
  await page.locator("#lang-pt").click();

  // 6. Aba Vendas + Inspetor de Atribuição
  await page.locator('.nav-tab[data-view="orders"]').click();
  await page.locator("#orders-table").getByText("ORD-1001").waitFor();
  await page.locator(".inspect-order-btn").first().click();
  await page.locator("#order-detail-modal").waitFor({ state: "visible" });
  await snap("04-orders-inspector.png");
  await page.locator("#close-order-modal").click();

  // 7. Aba Gerador de UTMs
  await page.locator('.nav-tab[data-view="utm"]').click();
  await page.locator("#utm-network-select").selectOption("google");
  check((await page.locator("#utm-template").textContent()).includes("{campaignid}"), "UTM Generator switches dynamic macros");
  await page.locator("#utm-network-select").selectOption("meta");
  await snap("05-utm-generator.png");

  // 8. Rajada de desempenho no coletor + Cron/Diagnóstico
  const times = [];
  for (let batch = 0; batch < 5; batch++) {
    await Promise.all(Array.from({ length: 10 }, async (_, i) => {
      const start = performance.now();
      const r = await fetch(base + "/api/collect", {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: "http://127.0.0.1:8793" },
        body: JSON.stringify({
          public_key: dash.public_key,
          event_name: "PageView",
          event_id: `load-${batch}-${i}`,
          visitor_id: visitor,
        }),
      });
      check(r.status === 200, `Collector burst ${batch}-${i}`);
      times.push(performance.now() - start);
    }));
  }
  times.sort((a, b) => a - b);
  results.performance = {
    requests: 50,
    concurrency: 10,
    p50_ms: Math.round(times[24]),
    p95_ms: Math.round(times[47]),
    max_ms: Math.round(times[49]),
    note: "Local wall time, not Cloudflare CPU/free capacity",
  };

  if (!process.env.SKIP_CF_SCHEDULED) {
    const cron = await fetch(base + "/cdn-cgi/handler/scheduled");
    check(cron.ok, "Scheduled handler invokes local Queue drain and retention");
  }

  await page.locator('.nav-tab[data-view="diagnostics"]').click();
  await page.locator("#refresh").click();
  await page.locator("#diag-cards .kv-item").first().waitFor();
  await snap("07-diagnostics-capi-cloudflare.png");

  // 9. Responsividade mobile + Configurações & LGPD
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator('.nav-tab[data-view="settings"]').click();
  await page.locator("#view-settings").waitFor({ state: "visible" });
  await snap("08-settings-lgpd-mobile.png");
  await page.setViewportSize({ width: 1400, height: 900 });

  check(errors.length === 0, "Zero browser JavaScript runtime/CSP errors");

  // 10. Logout revoga sessão no servidor
  await page.getByRole("button", { name: "Sair", exact: true }).click();
  await page.locator("#auth-view").waitFor({ state: "visible" });
  const afterLogoutStatus = await page.evaluate(async () => {
    const r = await fetch("/api/me", { credentials: "same-origin" });
    return r.status;
  });
  check(afterLogoutStatus === 401, "Logout clears HttpOnly session and returns 401 on /api/me");

  await writeFile("docs/validation/browser-worker-d1.json", JSON.stringify(results, null, 2));
  console.log(JSON.stringify({ ok: true, checksCount: results.checks.length, screenshots: results.screenshots, performance: results.performance }, null, 2));
} finally {
  await browser.close();
}
