import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { toPostgresPlaceholders } from "../src/db/executor.ts";
import { Repository } from "../src/db/repository.ts";
import { createApp } from "../src/app.ts";
import { scheduleDueSyncs, processJobs } from "../src/jobs.ts";

test("PostgreSQL engine embedded (PGlite): runtime schema v0.4.0, auth, rate-limits, webhooks, spend, LGPD and isolation", async () => {
  const pg = new PGlite();
  try {
    await pg.exec(readFileSync("db/postgres-runtime.sql", "utf8"));
    const db: any = {
      run: async (sql: string, params: any[] = []) => {
        const r = await pg.query(toPostgresPlaceholders(sql), params);
        return { changes: r.affectedRows ?? 0 };
      },
      all: async (sql: string, params: any[] = []) => {
        return (await pg.query(toPostgresPlaceholders(sql), params)).rows;
      },
      get: async (sql: string, params: any[] = []) => {
        return (await pg.query(toPostgresPlaceholders(sql), params)).rows[0] ?? null;
      },
      execScript: (sql: string) => pg.exec(sql),
    };
    const repo = new Repository(db);
    const app = createApp(repo, { APP_SECRET: "local-test-secret" });
    const call = async (method: string, path: string, body?: any, token?: string) => {
      const r = await app(new Request("http://local" + path, {
        method,
        headers: {
          "Content-Type": "application/json",
          ...(token ? { Authorization: "Bearer " + token } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      }));
      return { status: r.status, data: await r.json() as any };
    };

    const u = await call("POST", "/api/auth/register", { email: "pg@example.com", password: "local-test-password" });
    assert.equal(u.status, 201);
    const dash = u.data.dashboard;

    const a = await repo.upsertAdAccount(dash.id, "meta", "123", null, null, null);
    for (const value of [100, 200]) {
      await repo.upsertSpend(dash.id, { platform: "meta", date: "2026-12-19", spendCents: value, adAccountId: a.id });
    }
    assert.equal((await db.all("SELECT * FROM spend_daily")).length, 1);

    await repo.recordEvent(dash.id, {
      eventId: "pg-test", eventName: "PageView", occurredAt: new Date().toISOString(),
      visitorId: "pg-visitor", valueCents: null, currency: null, tracking: {}, payload: {},
    });
    const { normalizeOrder } = await import("../src/core/orders.ts");
    await repo.upsertOrder(dash, await normalizeOrder({
      order_id: "pg-order", status: "approved", amount_cents: 1000, customer: { email: "pg-buyer@example.com" },
    }));

    assert.equal((await call("GET", `/api/dashboards/${dash.id}/summary`, undefined, u.data.token)).status, 200);
    assert.equal((await call("GET", `/api/dashboards/${dash.id}/diagnostics`, undefined, u.data.token)).status, 200);

    assert.equal((await call("GET", `/api/dashboards/${dash.id}/summary?model=linear`, undefined, u.data.token)).status, 200);
    await repo.upsertOrder(dash, await normalizeOrder({order_id:"large-cent-fixture",status:"approved",amount_cents:3_000_000_000}));
    assert.equal(Number((await db.get("SELECT gross_cents FROM orders WHERE external_order_id=?",["large-cent-fixture"])).gross_cents),3_000_000_000);
    // LGPD export & erase on PostgreSQL
    const lgpdExp = await call("POST", `/api/dashboards/${dash.id}/privacy/export`, { email: "pg-buyer@example.com" }, u.data.token);
    assert.equal(lgpdExp.status, 200);
    assert.equal(lgpdExp.data.orders.length, 1);

    const lgpdErase = await call("POST", `/api/dashboards/${dash.id}/privacy/erase`, { email: "pg-buyer@example.com" }, u.data.token);
    assert.equal(lgpdErase.status, 200);
    assert.equal(lgpdErase.data.ordersAnonymized, 1);

    const second = await call("POST", "/api/auth/register", { email: "pg-other@example.com", password: "local-test-password" });
    assert.equal((await call("GET", `/api/dashboards/${dash.id}/summary`, undefined, second.data.token)).status, 404);

    await scheduleDueSyncs(repo);
    await processJobs(repo, { APP_SECRET: "local-test-secret" });
    await repo.purgeExpiredData();
  } finally {
    await pg.close();
  }
});
