import { migrateSqlite } from "../src/db/migrate.ts";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createApp } from "../src/app.ts";
import { Repository } from "../src/db/repository.ts";
import { createNodeSqliteExecutor } from "../src/db/node-sqlite.ts";

export async function makeTestApp() {
  const executor = createNodeSqliteExecutor(":memory:");
  await migrateSqlite(executor);
  const repo = new Repository(executor);
  const app = createApp(repo, { APP_SECRET: "test-secret-for-local-tests-only" });
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await app(new Request(`http://test.local${path}`, {
      method,
      headers: { "Content-Type": "application/json", ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    }));
    return { status: res.status, data: await res.json().catch(() => ({})) as any };
  };
  const register = async (email = "ana@example.com") => {
    const r = await call("POST", "/api/auth/register", { email, password: "senha-forte-123", name: "Ana" });
    return r.data;
  };
  return { app, repo, executor, call, register };
}
