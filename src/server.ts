import { previewGate } from "./preview.ts";
// Servidor Node para desenvolvimento local e instalação independente Docker (sem Cloudflare).
// Banco: SQLite local por padrão; PostgreSQL se DATABASE_URL estiver definida.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, resolve, relative } from "node:path";
import { migrateSqlite } from "./db/migrate.ts";
import { processJobs, scheduleDueSyncs, recoverPurchases } from "./jobs.ts";
import { createApp, SECURITY_HEADERS } from "./app.ts";
import { Repository } from "./db/repository.ts";
import { createNodeSqliteExecutor } from "./db/node-sqlite.ts";
import { createPostgresExecutor } from "./db/postgres.ts";

const port = Number(process.env.PORT ?? 8787);
const publicDir = join(process.cwd(), "public");

let repo: Repository;
if (process.env.DATABASE_URL) {
  repo = new Repository(await createPostgresExecutor(process.env.DATABASE_URL));
  console.log("banco: PostgreSQL (DATABASE_URL)");
} else {
  const dbPath = process.env.SQLITE_PATH ?? "tracker.db";
  const executor = createNodeSqliteExecutor(dbPath);
  await migrateSqlite(executor);
  repo = new Repository(executor);
  console.log(`banco: SQLite local (${dbPath})`);
}

const appEnv = {
  APP_SECRET: process.env.APP_SECRET,
  PRIVATE_PREVIEW:process.env.PRIVATE_PREVIEW,
  PREVIEW_ACCESS_KEY:process.env.PREVIEW_ACCESS_KEY,
  EXTERNAL_INTEGRATIONS_DISABLED:process.env.EXTERNAL_INTEGRATIONS_DISABLED,
  META_API_VERSION: process.env.META_API_VERSION,
  META_APP_ID: process.env.META_APP_ID,
  META_APP_SECRET: process.env.META_APP_SECRET,
  META_REDIRECT_URI: process.env.META_REDIRECT_URI,
  PASSWORD_RESET_WEBHOOK_URL: process.env.PASSWORD_RESET_WEBHOOK_URL,
};

const app = createApp(repo, appEnv);

let running = false;
let ticks = 0;
setInterval(async () => {
  if (running) return;
  running = true;
  ticks++;
  try {
    await recoverPurchases(repo);
    await scheduleDueSyncs(repo);
    await processJobs(repo, appEnv);
    if (ticks % 60 === 0) await repo.purgeExpiredData();
  } catch {
    console.error("background jobs failed");
  } finally {
    running = false;
  }
}, 30_000).unref();

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? `localhost:${port}`}`);
  const isApi = url.pathname.startsWith("/api/") ||
    url.pathname === "/health" || url.pathname === "/healthz" || url.pathname === "/readyz";

  if (!isApi && url.pathname!=="/__preview/unlock") {
    const earlyGate=await previewGate(new Request(url,{headers:req.headers as any}),appEnv);
    if(earlyGate){res.writeHead(earlyGate.status,Object.fromEntries(earlyGate.headers as any));res.end(await earlyGate.text());return;}
    let decoded: string;
    try { decoded = decodeURIComponent(url.pathname); } catch { res.writeHead(400); res.end(); return; }
    const file = decoded === "/" ? "index.html" : decoded.replace(/^\/+/, "");
    const target = resolve(publicDir, file);
    const rel = relative(publicDir, target);
    if (rel.startsWith("..") || rel.includes(":") || file.split(/[\\/]/).some((s) => s.startsWith(".") || s.startsWith("_"))) {
      res.writeHead(404);
      res.end();
      return;
    }
    try {
      const content = await readFile(target);
      const staticHeaders: Record<string, string> = {
        "Content-Type": MIME[extname(file)] ?? "application/octet-stream",
        "X-Content-Type-Options": "nosniff",
      };
      if (file !== "tracker.js") {
        Object.assign(staticHeaders, SECURITY_HEADERS);
      } else {
        staticHeaders["Cache-Control"] = "public, max-age=300";
      }
      res.writeHead(200, staticHeaders);
      res.end(content);
      return;
    } catch {
      /* cai para API / 404 abaixo */
    }
  }

  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > 262_144) {
      res.writeHead(413, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "payload excede 256 KiB" }));
      return;
    }
    chunks.push(chunk as Buffer);
  }
  const reqHeaders = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (Array.isArray(v)) v.forEach((item) => reqHeaders.append(k, item));
    else if (v !== undefined) reqHeaders.set(k, v);
  }
  reqHeaders.delete("cf-connecting-ip");
  reqHeaders.delete("x-forwarded-for");
  if (req.socket?.remoteAddress) {
    reqHeaders.set("x-forwarded-for", req.socket.remoteAddress);
  }
  const request = new Request(url, {
    method: req.method,
    headers: reqHeaders,
    body: ["GET", "HEAD"].includes(req.method ?? "GET") ? undefined : Buffer.concat(chunks),
  });
  const response = await previewGate(request,appEnv) ?? await app(request);
  const outHeaders: Record<string, string | string[]> = {};
  response.headers.forEach((val, key) => { outHeaders[key] = val; });
  const setCookie = (response.headers as any).getSetCookie?.();
  if (Array.isArray(setCookie) && setCookie.length) outHeaders["set-cookie"] = setCookie;
  res.writeHead(response.status, outHeaders);
  res.end(Buffer.from(await response.arrayBuffer()));
}).listen(port, () => console.log(`Tracker rodando em http://localhost:${port}`));
