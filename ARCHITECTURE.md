# Implemented architecture

The application is the audited continuation of the supplied tracker v0.4.0. TypeScript with erasable syntax runs in Node or Cloudflare Workers without a separate application build.

- public/: original PT/EN dashboard and embeddable tracker. Public compatibility API is window.Tracker; consent-aware capture/decorating is isolated by dashboard public key.
- src/app.ts: Fetch router, authentication/CSRF, tenant checks, collector CORS, signed/token webhooks, reporting and integration settings.
- src/db/: common SQL interface, D1, SQLite and pg executors, scoped repository and versioned local migrations. db/postgres-runtime.sql is for a fresh PostgreSQL installation; do not use an older conceptual schema.
- src/core/: order normalization/state machine, gateway contracts, UTM attribution, integer-cent metrics, rate limiting and established WebCrypto operations.
- src/meta/client.ts: real official Graph HTTP endpoints for OAuth, discovery, insights and CAPI; tests inject a transport only locally.
- src/jobs.ts: durable conversion intent, stable event ID, conditional lease, eligibility/backoff, terminal failure and scoped sync state. Queues transports wakeup signals; D1/SQL stores jobs. Cron recovers and schedules work. Node runs its own background loop.
- src/preview.ts: optional shared review gate, signed expiring HttpOnly cookie, fail-closed configuration. It runs before every static/private route in staging. The write-only collector/webhook surfaces continue their normal checks.

Each tenant's dashboards, visitors, events, orders, credentials, jobs and spend carry scoped identifiers. A public collector key is not a secret or anti-abuse credential. User roles are account-wide; membership in an account grants its dashboards. Native provider signatures are verified against per-dashboard encrypted settings. APP_SECRET stays outside the database and repository.

Multi-touch report queries are bounded (2,000 orders/20,000 total touches/1,000 per journey); exceeding the budget returns an explicit error rather than silent truncation. This reduces SQL call count but is not a production capacity guarantee. Free Workers/D1 CPU/query limits still need actual deployment measurements.

No Redis or paid service is required for local operation. PostgreSQL Docker installation and real provider/network behavior remain separate validation tasks. See docs/LIMITATIONS.md.
