// Adaptador SQLite local via node:sqlite (Node 22+), para desenvolvimento e testes.
// Em produção Cloudflare usa-se o adaptador D1 com o mesmo SQL.
import { DatabaseSync } from "node:sqlite";
import type { SqlExecutor } from "./executor.ts";

export function createNodeSqliteExecutor(path = ":memory:"): SqlExecutor & { close(): void } {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA foreign_keys = ON;");
  const norm = (params: unknown[] = []) =>
    params.map((p) => (p === undefined ? null : typeof p === "boolean" ? (p ? 1 : 0) : p)) as any[];
  return {
    async run(sql, params) {
      const info: any = db.prepare(sql).run(...norm(params));
      return { changes: Number(info.changes ?? 0) };
    },
    async all(sql, params) { return db.prepare(sql).all(...norm(params)) as any[]; },
    async get(sql, params) { return (db.prepare(sql).get(...norm(params)) as any) ?? null; },
    async execScript(script) { db.exec(script); },
    close() { db.close(); },
  };
}
