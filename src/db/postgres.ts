// Adaptador PostgreSQL para instalação independente (Docker).
// Usa o driver "pg" (MIT). O schema executável está em db/postgres-runtime.sql;
// as queries do repositório usam o subconjunto SQL comum a SQLite/Postgres.
// NOTA DE STATUS: testado localmente apenas quanto à conversão de placeholders;
// validação contra um Postgres real é item pendente em STATUS_REPORT.md.
import { toPostgresPlaceholders, type SqlExecutor } from "./executor.ts";

export async function createPostgresExecutor(connectionString: string): Promise<SqlExecutor & { close(): Promise<void> }> {
  const { default: pg } = await import("pg");
  pg.types.setTypeParser(20,(value: string) => {
    const n=Number(value); if(!Number.isSafeInteger(n))throw new Error("SQL integer exceeds safe range"); return n;
  });
  const pool = new pg.Pool({ connectionString });
  const norm = (params: unknown[] = []) => params.map((p) => (p === undefined ? null : p));
  return {
    async run(sql, params) {
      const res = await pool.query(toPostgresPlaceholders(sql), norm(params) as any[]);
      return { changes: res.rowCount ?? 0 };
    },
    async all(sql, params) {
      const res = await pool.query(toPostgresPlaceholders(sql), norm(params) as any[]);
      return res.rows;
    },
    async get(sql, params) {
      const res = await pool.query(toPostgresPlaceholders(sql), norm(params) as any[]);
      return res.rows[0] ?? null;
    },
    async execScript(script) { await pool.query(script); },
    async close() { await pool.end(); },
  };
}
