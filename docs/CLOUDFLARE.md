# Cloudflare: private preview, free tier and limits

Checked against official documentation on 2026-12-19. Free software does not imply unlimited free hosting.

| Resource | Free reference |
|---|---|
| Workers | 100,000 dynamic requests/day across the account; 10 ms CPU/invocation |
| D1 | 500 MB/database; 10 databases; 5M rows read/day and 100k rows written/day across account |
| Queues | 10,000 operations/day, usually ~3 per successful small message; 24-hour retention |
| Assets | Static asset requests can be free when served without Worker execution |

**Private preview routes every asset through the gate's Worker. Those requests consume Worker requests/CPU; do not assume the public static-assets free path applies to gated pages.** Index maintenance also consumes D1 writes. These quotas do not prove a sales/event volume the application can sustain. Existing activity in the same account consumes shared quotas.

A Workers Paid upgrade starts at US$5/month plus metered overages; it is optional, not authorized or enabled by these instructions. Queues Paid includes 1M operations/month and then US$0.40/million; D1/Workers have separate meters. Do not enable a paid subscription or buy a domain automatically. Within Free, requests/queries may fail after limits rather than silently providing unlimited capacity. No charge or upgrade was performed in this audit.

## Safe deployment sequence

1. Inspect the authenticated profile with the official Wrangler auth commands and pin the intended account_id in a **local ignored deployment config**. Do not change a global default or use a different person's account. Use --profile for resource/deploy commands or a directory-specific binding. Check the actual account and scopes before any write.
2. Use a new unique Worker name, a new D1 database, new Queue and new DLQ. Verify those names are absent before creation. Never bind an existing app/database/domain for this preview. Needed access is Workers Scripts Write, D1 Write and Queues Write (plus account/user read for identity); constrain it to the intended account in the official authorization flow. Do not put tokens in chat or source.
3. Start from wrangler.preview.example.toml, set run_worker_first=true, PRIVATE_PREVIEW=true and EXTERNAL_INTEGRATIONS_DISABLED=true. Replace resource placeholders with the newly created IDs only in the ignored config.
4. Apply migrations to that new database. Generate independent APP_SECRET and PREVIEW_ACCESS_KEY (at least 32 random bytes each). Supply secrets through Wrangler's protected secret mechanism/stdin; never command arguments or a commit. Missing secrets cause HTTP 503, so the first code upload is closed even before secrets are installed.
5. Deploy to the free workers.dev URL. Disable public version-preview URLs. A shared preview key unlocks a signed expiring HttpOnly cookie, followed by individual application login. The collector, tracker.js and authenticated/signed webhooks remain public write-only integration surfaces, with origin/token/signature checks. Public signup and private data remain behind the preview gate.
6. Verify anonymous denial, authorized browser registration/login, roles/isolation, reporting, integration configuration and collector receipt using disposable fixtures only. Keep external integrations disabled. A separate provider-owned sandbox pilot requires explicit credentials/authorization and Test Events.

The CI workflow never deploys. An authorized remote upload and a verified URL must be recorded separately from dry-run/build success.

Official references: [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/), [Workers limits](https://developers.cloudflare.com/workers/platform/limits/), [D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/), [D1 limits](https://developers.cloudflare.com/d1/platform/limits/), [Queues pricing](https://developers.cloudflare.com/queues/platform/pricing/), [profiles](https://developers.cloudflare.com/workers/wrangler/profiles/).
