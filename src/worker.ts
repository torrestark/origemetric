import { previewGate } from "./preview.ts";
import { RateLimiter } from "./core/rate-limit.ts";
const isolateLimiter = new RateLimiter();
// Entrada Cloudflare Workers: fetch (API + assets estáticos via Workers Assets),
// scheduled (Cron: recuperação CAPI, sync Meta fatiado e retenção LGPD) e queue (consumo durável).
import { processJobs, scheduleDueSyncs, recoverPurchases } from "./jobs.ts";
import { createApp, SECURITY_HEADERS } from "./app.ts";
import { Repository } from "./db/repository.ts";
import { createD1Executor } from "./db/d1.ts";

export interface Env {
  DB: D1Database;
  PRIVATE_PREVIEW?: string;
  PREVIEW_ACCESS_KEY?: string;
  EXTERNAL_INTEGRATIONS_DISABLED?: string;
  APP_SECRET?: string;
  META_API_VERSION?: string;
  META_APP_ID?: string;
  META_APP_SECRET?: string;
  META_REDIRECT_URI?: string;
  PASSWORD_RESET_WEBHOOK_URL?: string;
  EVENTS_QUEUE?: Queue;
  ASSETS?: Fetcher;
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const gate = await previewGate(req,env);
    if(gate)return gate;
    const url = new URL(req.url);
    const isApi = url.pathname.startsWith("/api/") ||
      url.pathname === "/health" || url.pathname === "/healthz" || url.pathname === "/readyz";
    if (!isApi && env.ASSETS) {
      const assetRes = await env.ASSETS.fetch(req);
      const headers = new Headers(assetRes.headers);
      // tracker.js pode ser carregado em páginas externas; demais assets recebem CSP/X-Frame-Options do painel.
      if (url.pathname === "/tracker.js") {
        headers.set("X-Content-Type-Options", "nosniff");
        headers.set("Cache-Control", "public, max-age=300");
      } else {
        for (const [k, v] of Object.entries(SECURITY_HEADERS)) {
          if (!headers.has(k)) headers.set(k, v);
        }
      }
      return new Response(assetRes.body, { status: assetRes.status, headers });
    }
    const app = createApp(new Repository(createD1Executor(env.DB)), {...env,RATE_LIMITER:isolateLimiter});
    return app(req);
  },

  async scheduled(_event: ScheduledEvent, env: Env): Promise<void> {
    const repo = new Repository(createD1Executor(env.DB));
    await recoverPurchases(repo);
    await scheduleDueSyncs(repo);
    await repo.purgeExpiredData();
    if (env.EVENTS_QUEUE) await env.EVENTS_QUEUE.send({ type: "drain" });
    else await processJobs(repo, env);
  },

  async queue(batch: MessageBatch<any>, env: Env): Promise<void> {
    const repo = new Repository(createD1Executor(env.DB));
    try {
      await processJobs(repo, env);
      for (const message of batch.messages) message.ack();
    } catch {
      for (const message of batch.messages) message.retry();
    }
  },
};
