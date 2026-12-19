import { test } from "node:test";
import assert from "node:assert/strict";
import { makeTestApp } from "./helpers.ts";
import { createApp } from "../src/app.ts";

const secret = "test-secret-for-local-tests-only";

test("segurança: cookie HttpOnly, bloqueio CSRF, headers CSP, recuperação de senha, rate limit 429 e LGPD export/erase", async () => {
  const { repo } = await makeTestApp();
  let capturedResetToken = "";
  const app = createApp(repo, {
    APP_SECRET: secret,
    ON_PASSWORD_RESET: ({ token }) => { capturedResetToken = token; },
    RATE_LIMITS: { loginMax: 3, loginWindowSec: 60 },
  });

  // 1) Registro emite cookie HttpOnly + SameSite=Lax + headers de segurança
  const regRes = await app(new Request("https://tracker.local/api/auth/register", {
    method: "POST",
    headers: { "Content-Type": "application/json", "CF-Connecting-IP": "203.0.113.1" },
    body: JSON.stringify({ email: "sec@example.com", password: "Password-Strong-1" }),
  }));
  assert.equal(regRes.status, 201);
  const setCookie = regRes.headers.get("set-cookie") ?? "";
  assert.match(setCookie, /trk_session=.*HttpOnly/i);
  assert.match(setCookie, /SameSite=Lax/i);
  assert.match(setCookie, /Secure/i);
  assert.equal(regRes.headers.get("x-frame-options"), "DENY");
  assert.equal(regRes.headers.get("x-content-type-options"), "nosniff");
  assert.ok(regRes.headers.get("content-security-policy")?.includes("frame-ancestors 'none'"));

  const regData: any = await regRes.json();
  const cookieHeader = setCookie.split(";")[0];
  const dashId = regData.dashboard.id;
  const base = `/api/dashboards/${dashId}`;

  // 2) Autenticação por cookie funciona em GET; mutação cross-site sem X-Requested-With / Origin igual é bloqueada por CSRF!
  const meCookie = await app(new Request("https://tracker.local/api/me", {
    headers: { Cookie: cookieHeader },
  }));
  assert.equal(meCookie.status, 200);

  const csrfAttack = await app(new Request(`https://tracker.local${base}/api-tokens`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Cookie: cookieHeader,
      Origin: "https://evil-attacker.example",
    },
    body: JSON.stringify({ name: "Stolen" }),
  }));
  assert.equal(csrfAttack.status, 403);

  const legitCookiePost = await app(new Request(`https://tracker.local${base}/api-tokens`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Cookie: cookieHeader,
      "X-Requested-With": "Tracker",
    },
    body: JSON.stringify({ name: "Legit" }),
  }));
  assert.equal(legitCookiePost.status, 201);
  const apiToken = ((await legitCookiePost.json()) as any).token;

  // 3) Recuperação de senha sem enumeração + revogação automática de sessões anteriores
  const unknownForgot = await app(new Request("https://tracker.local/api/auth/forgot-password", {
    method: "POST",
    headers: { "Content-Type": "application/json", "CF-Connecting-IP": "203.0.113.2" },
    body: JSON.stringify({ email: "nao-existe@example.com" }),
  }));
  assert.equal(unknownForgot.status, 200);
  assert.equal(capturedResetToken, "");

  const knownForgot = await app(new Request("https://tracker.local/api/auth/forgot-password", {
    method: "POST",
    headers: { "Content-Type": "application/json", "CF-Connecting-IP": "203.0.113.2" },
    body: JSON.stringify({ email: "sec@example.com" }),
  }));
  assert.equal(knownForgot.status, 200);
  assert.match(capturedResetToken, /^rst_/);

  const resetOk = await app(new Request("https://tracker.local/api/auth/reset-password", {
    method: "POST",
    headers: { "Content-Type": "application/json", "CF-Connecting-IP": "203.0.113.2" },
    body: JSON.stringify({ token: capturedResetToken, password: "New-Password-Strong-2" }),
  }));
  assert.equal(resetOk.status, 200);

  // Sessão antiga deve ter sido invalidada
  const oldSessionAfterReset = await app(new Request("https://tracker.local/api/me", {
    headers: { Cookie: cookieHeader },
  }));
  assert.equal(oldSessionAfterReset.status, 401);

  // Reuso do mesmo token de reset deve falhar
  const replayReset = await app(new Request("https://tracker.local/api/auth/reset-password", {
    method: "POST",
    headers: { "Content-Type": "application/json", "CF-Connecting-IP": "203.0.113.2" },
    body: JSON.stringify({ token: capturedResetToken, password: "Another-Password-3" }),
  }));
  assert.equal(replayReset.status, 400);

  // 4) Rate limit de login (3 tentativas -> 4ª tentativa retorna 429 com Retry-After)
  for (let i = 0; i < 3; i++) {
    const bad = await app(new Request("https://tracker.local/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "203.0.113.99" },
      body: JSON.stringify({ email: "sec@example.com", password: "wrong-password" }),
    }));
    assert.equal(bad.status, 401);
  }
  const throttled = await app(new Request("https://tracker.local/api/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json", "CF-Connecting-IP": "203.0.113.99" },
    body: JSON.stringify({ email: "sec@example.com", password: "wrong-password" }),
  }));
  assert.equal(throttled.status, 429);
  assert.ok(Number(throttled.headers.get("retry-after")) >= 1);

  // Login legítimo de outro IP com a nova senha funciona
  const newLogin = await app(new Request("https://tracker.local/api/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json", "CF-Connecting-IP": "203.0.113.5" },
    body: JSON.stringify({ email: "sec@example.com", password: "New-Password-Strong-2" }),
  }));
  assert.equal(newLogin.status, 200);
  const newBearer = { Authorization: `Bearer ${((await newLogin.json()) as any).token}` };

  // 5) LGPD: Exportação e Anonimização/Exclusão de dados do titular + Isolamento absoluto entre tenants
  await app(new Request("https://tracker.local/api/collect", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      public_key: regData.dashboard.public_key,
      visitor_id: "vis-lgpd-1",
      tracking: { utm_source: "facebook", utm_campaign: "Camp LGPD|91" },
      event_name: "PageView",
      event_id: "ev-lgpd-1",
    }),
  }));
  await app(new Request("https://tracker.local/api/ingest/orders", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-api-token": apiToken },
    body: JSON.stringify({
      order_id: "ORD-LGPD-1",
      status: "approved",
      amount_cents: 15000,
      visitor_id: "vis-lgpd-1",
      customer: { name: "Maria Titular", email: "maria.lgpd@example.com", phone: "11955554444" },
    }),
  }));

  // Tenant B tenta acessar rotas críticas do Tenant A (isolamento total)
  const tenantBRes = await app(new Request("https://tracker.local/api/auth/register", {
    method: "POST",
    headers: { "Content-Type": "application/json", "CF-Connecting-IP": "203.0.113.50" },
    body: JSON.stringify({ email: "intruder@example.com", password: "Password-Strong-9" }),
  }));
  const authB = { Authorization: `Bearer ${((await tenantBRes.json()) as any).token}` };

  for (const [method, route, body] of [
    ["GET", `${base}/diagnostics`, undefined],
    ["GET", `${base}/webhooks`, undefined],
    ["GET", `${base}/export/orders.csv`, undefined],
    ["GET", `${base}/export/campaigns.csv`, undefined],
    ["GET", `${base}/export/full.json`, undefined],
    ["POST", `${base}/privacy/export`, { email: "maria.lgpd@example.com" }],
    ["POST", `${base}/privacy/erase`, { email: "maria.lgpd@example.com" }],
  ] as const) {
    const res = await app(new Request(`https://tracker.local${route}`, {
      method,
      headers: { "Content-Type": "application/json", ...authB },
      body: body ? JSON.stringify(body) : undefined,
    }));
    assert.equal(res.status, 404, `cross-tenant access to ${route} must return 404`);
  }

  // Exportação LGPD pelo dono legítimo encontra 1 pedido, 1 toque e 1 evento
  const expRes = await app(new Request(`https://tracker.local${base}/privacy/export`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...newBearer },
    body: JSON.stringify({ email: "maria.lgpd@example.com" }),
  }));
  assert.equal(expRes.status, 200);
  const expData: any = await expRes.json();
  assert.equal(expData.orders.length, 1);
  assert.equal(expData.touches.length, 1);
  assert.equal(expData.events.length, 1);

  // Anonimização / Exclusão LGPD apaga toques/eventos e anonimiza o pedido preservando contabilidade
  const eraseRes = await app(new Request(`https://tracker.local${base}/privacy/erase`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...newBearer },
    body: JSON.stringify({ email: "maria.lgpd@example.com" }),
  }));
  assert.equal(eraseRes.status, 200);
  const eraseData: any = await eraseRes.json();
  assert.equal(eraseData.ordersAnonymized, 1);
  assert.equal(eraseData.touchesDeleted, 1);
  assert.equal(eraseData.eventsDeleted, 1);

  const afterErase = await app(new Request(`https://tracker.local${base}/privacy/export`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...newBearer },
    body: JSON.stringify({ email: "maria.lgpd@example.com" }),
  }));
  assert.equal(((await afterErase.json()) as any).orders.length, 0);

  // Revogação de token de API impede uso imediato
  const tokensList: any = await (await app(new Request(`https://tracker.local${base}/api-tokens`, { headers: newBearer }))).json();
  const tokenId = tokensList.tokens[0].id;
  const revRes = await app(new Request(`https://tracker.local${base}/api-tokens/${tokenId}/revoke`, {
    method: "POST",
    headers: newBearer,
  }));
  assert.equal(revRes.status, 200);

  const postAfterRevoke = await app(new Request("https://tracker.local/api/ingest/orders", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-api-token": apiToken },
    body: JSON.stringify({ order_id: "ORD-BLOCKED", status: "approved", amount_cents: 1000 }),
  }));
  assert.equal(postAfterRevoke.status, 401);
});
