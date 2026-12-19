// Rate limiter híbrido (memória por isolate + persistência SQL opcional para rotas críticas).
// Otimizado para Cloudflare Workers Free: bloqueia rajadas em memória sem gastar escritas no D1,
// e usa SQL em endpoints sensíveis (login, registro, reset de senha) para consistência entre isolates.
import type { SqlExecutor } from "../db/executor.ts";

interface MemBucket {
  hits: number;
  resetAtMs: number;
}

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  retryAfterSeconds: number;
}

export class RateLimiter {
  private mem: Map<string, MemBucket>;
  private maxMemEntries: number;

  constructor(maxMemEntries = 4096) {
    this.mem = new Map();
    this.maxMemEntries = maxMemEntries;
  }

  private gc(nowMs: number) {
    if (this.mem.size < this.maxMemEntries) return;
    for (const [k, v] of this.mem) {
      if (v.resetAtMs <= nowMs) this.mem.delete(k);
    }
    if (this.mem.size >= this.maxMemEntries) {
      const first = this.mem.keys().next().value;
      if (first) this.mem.delete(first);
    }
  }

  checkMemory(key: string, maxHits: number, windowSeconds: number): RateLimitResult {
    const nowMs = Date.now();
    this.gc(nowMs);
    const cur = this.mem.get(key);
    if (!cur || cur.resetAtMs <= nowMs) {
      const resetAtMs = nowMs + windowSeconds * 1000;
      this.mem.set(key, { hits: 1, resetAtMs });
      return { allowed: true, remaining: Math.max(0, maxHits - 1), retryAfterSeconds: windowSeconds };
    }
    cur.hits += 1;
    const retryAfterSeconds = Math.max(1, Math.ceil((cur.resetAtMs - nowMs) / 1000));
    if (cur.hits > maxHits) {
      return { allowed: false, remaining: 0, retryAfterSeconds };
    }
    return { allowed: true, remaining: Math.max(0, maxHits - cur.hits), retryAfterSeconds };
  }

  async checkPersistent(
    db: SqlExecutor, key: string, maxHits: number, windowSeconds: number,
  ): Promise<RateLimitResult> {
    // Camada 1: bloqueio imediato em memória se já estourou neste isolate (0 leituras/escritas D1).
    const fast = this.mem.get(key);
    const nowMs = Date.now();
    if (fast && fast.resetAtMs > nowMs && fast.hits >= maxHits) {
      return {
        allowed: false,
        remaining: 0,
        retryAfterSeconds: Math.max(1, Math.ceil((fast.resetAtMs - nowMs) / 1000)),
      };
    }

    const nowIso = new Date(nowMs).toISOString();
    const nextResetIso = new Date(nowMs + windowSeconds * 1000).toISOString();
    await db.run(
      `INSERT INTO rate_limits (bucket_key, hits, reset_at) VALUES (?, 1, ?)
       ON CONFLICT(bucket_key) DO UPDATE SET
         hits = CASE WHEN rate_limits.reset_at <= ? THEN 1 ELSE rate_limits.hits + 1 END,
         reset_at = CASE WHEN rate_limits.reset_at <= ? THEN ? ELSE rate_limits.reset_at END`,
      [key, nextResetIso, nowIso, nowIso, nextResetIso],
    );
    const row = await db.get<{ hits: number; reset_at: string }>(
      "SELECT hits, reset_at FROM rate_limits WHERE bucket_key = ?", [key]);
    const hits = Number(row?.hits ?? 1);
    const resetAtMs = row?.reset_at ? Date.parse(row.reset_at) : (nowMs + windowSeconds * 1000);
    this.gc(nowMs);
    this.mem.set(key, { hits, resetAtMs });
    const retryAfterSeconds = Math.max(1, Math.ceil((resetAtMs - nowMs) / 1000));
    return {
      allowed: hits <= maxHits,
      remaining: Math.max(0, maxHits - hits),
      retryAfterSeconds,
    };
  }
}

export function clientIpFromRequest(req: Request): string {
  const cf = req.headers.get("cf-connecting-ip");
  if (cf) return cf.trim().slice(0, 64);
  const xff = req.headers.get("x-forwarded-for");
  if (xff) return xff.split(",")[0].trim().slice(0, 64);
  return "local";
}
