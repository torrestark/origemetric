import { test } from "node:test";
import assert from "node:assert/strict";
import { makeTestApp } from "./helpers.ts";

test("registro, login e isolamento entre usuários", async () => {
  const { call, register } = await makeTestApp();
  const ana = await register("ana@example.com");
  assert.ok(ana.token && ana.dashboard.id);
  const authAna = { Authorization: `Bearer ${ana.token}` };

  const login = await call("POST", "/api/auth/login", { email: "ana@example.com", password: "senha-forte-123" });
  assert.equal(login.status, 200);
  const bad = await call("POST", "/api/auth/login", { email: "ana@example.com", password: "errada-123" });
  assert.equal(bad.status, 401);
  const dup = await call("POST", "/api/auth/register", { email: "ana@example.com", password: "senha-forte-123" });
  assert.equal(dup.status, 409);

  // Outro usuário não enxerga o dashboard da Ana (isolamento multi-tenant).
  const bob = await register("bob@example.com");
  const authBob = { Authorization: `Bearer ${bob.token}` };
  const stolen = await call("GET", `/api/dashboards/${ana.dashboard.id}/summary`, undefined, authBob);
  assert.equal(stolen.status, 404);
  const own = await call("GET", `/api/dashboards/${ana.dashboard.id}/summary`, undefined, authAna);
  assert.equal(own.status, 200);
  const anon = await call("GET", `/api/dashboards/${ana.dashboard.id}/summary`);
  assert.equal(anon.status, 401);

  // Convidar membro libera leitura; viewer não escreve.
  const invite = await call("POST", `/api/dashboards/${ana.dashboard.id}/members`,
    { email: "bob@example.com", role: "viewer" }, authAna);
  assert.equal(invite.status, 200);
  const afterInvite = await call("GET", `/api/dashboards/${ana.dashboard.id}/summary`, undefined, authBob);
  assert.equal(afterInvite.status, 200);
  const writeAsViewer = await call("POST", `/api/dashboards/${ana.dashboard.id}/spend`,
    { date: "2026-12-19", spend_cents: 1000 }, authBob);
  assert.equal(writeAsViewer.status, 403);
});
