// Adaptador Cloudflare D1. Recebe o binding DB do Worker (env.DB).
import type { SqlExecutor } from "./executor.ts";

export function createD1Executor(db: D1Database): SqlExecutor {
  const norm = (params: unknown[] = []) =>
    params.map((p) => (p === undefined ? null : typeof p === "boolean" ? (p ? 1 : 0) : p));
  return {
    async run(sql, params) {
      const res: any = await db.prepare(sql).bind(...norm(params)).run();
      return { changes: Number(res?.meta?.changes ?? 0) };
    },
    async all(sql, params) {
      const res: any = await db.prepare(sql).bind(...norm(params)).all();
      return res.results ?? [];
    },
    async get(sql, params) {
      return (await db.prepare(sql).bind(...norm(params)).first()) ?? null;
    },
    async execScript(script) {
      // D1 exec() aceita múltiplas instruções separadas por ; (usado só em migração local/teste).
      await db.exec(script);
    },
  };
}
