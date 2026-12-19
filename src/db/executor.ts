// Interface mínima de SQL compartilhada por D1, SQLite local e Postgres.
// Placeholders sempre "?" (o adaptador Postgres converte para $1..$n).
export interface SqlExecutor {
  run(sql: string, params?: unknown[]): Promise<{ changes: number }>;
  all<T = any>(sql: string, params?: unknown[]): Promise<T[]>;
  get<T = any>(sql: string, params?: unknown[]): Promise<T | null>;
  execScript(script: string): Promise<void>;
}

/** Converte placeholders ? para $1..$n (Postgres), ignorando ? dentro de strings simples. */
export function toPostgresPlaceholders(sql: string): string {
  let n = 0; let inString = false; let out = "";
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (ch === "'") inString = !inString;
    if (ch === "?" && !inString) out += `$${++n}`;
    else out += ch;
  }
  return out;
}
