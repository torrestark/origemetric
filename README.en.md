# Origemetric

**Open-source, self-hosted campaign attribution and marketing operations.** [Português](README.md)

Origemetric connects campaign parameters and browser events to authenticated order webhooks, ad spend and financial reports. MIT-licensed code, no mandatory subscription and no dependency on any particular merchant.

**Status: audited v0.4.1 candidate, continued from the v0.4.0 source package.** Local verification passed 35 automated tests, 67 rerun upstream browser checks and 21 independent browser checks. Meta/provider integration, Docker and PostgreSQL TCP validation remain pending. Prepared files are not evidence of a published repository or hosted service. See [status](STATUS_REPORT.md) and [audit](docs/AUDIT.md).

![Actual local fixture dashboard](docs/screenshots/02-overview-en.png)

## Locally verified functionality

UTM/click-ID capture, allowed checkout destinations, consent gating/revocation, scoped CORS and idempotent events; order lifecycle and signed webhook adapters; first/last/linear attribution; integer-cent financial reporting; PT/EN interface; HttpOnly sessions, CSRF, roles and tenant isolation; encrypted integration credentials; real HTTP clients for Meta OAuth, Insights and CAPI, with durable jobs, backoff and terminal failures. Meta transport is mocked only inside tests. Privacy export/erasure controls are not a legal compliance certification.

## Run locally

Node >=22.18 is required (audited with Node 26.14). Install dependencies and run:

```sh
npm ci --ignore-scripts
npm test
npm run typecheck
npm start
```

Open `http://localhost:8787`. SQLite migrations run automatically. This is local development, not a public hosting setup. Set a strong stable APP_SECRET before saving any integration credential. To load a local .env file, replace every placeholder in .env.example and run `node --env-file=.env src/server.ts`. Do not commit secrets.

For local Cloudflare runtime tests:

```sh
npm run cf:d1:migrate:local
npx wrangler dev --local --port 8792 --test-scheduled --var PRIVATE_PREVIEW:false
npm run test:browser
```

On Windows the browser test uses Edge; on Linux it uses Playwright Chromium. Only the local test server disables the preview gate. Deployment templates default to private preview with every static asset routed through the Worker. Missing secrets fail closed; unlocking requires a preview key followed by the application's individual login. Public write-only collector/webhook endpoints retain their origin/token/signature checks. Outbound Meta integration is disabled in staging.

## Self-hosting

Copy `.env.example`, set unique secrets and a PostgreSQL password, then `docker compose up -d --build`. New PostgreSQL databases initialize from `db/postgres-runtime.sql`. SQL was tested using embedded PostgreSQL (PGlite); Docker, the pg driver and TCP service were not exercised in this audit. Do not apply a clean-install schema to an existing database.

## Important boundaries

Meta/gateway code uses official HTTP interfaces where documented, but no provider-issued credential or real provider delivery was used in this audit. Native Kirvano/Yampi-family claims are provisional generic-envelope compatibility, not provider certification. Test-mode Stripe/Shopify events and `isTest` payloads do not become commercial sales or CAPI events. Partial refunds and refund-resource-only payloads require reconciliation and are explicitly rejected. CAPI requires approved orders, consent and real browser context, with stable event IDs; never send synthetic purchases to a production pixel.

Cloudflare Free quotas and local timings do not prove production capacity. Before a public multi-user service, measure CPU, complete backup/restore and operational reviews, and validate external integrations through an explicitly authorized sandbox pilot.

[Cloudflare guide](docs/CLOUDFLARE.md) · [API](docs/API.md) · [Security](SECURITY.md) · [Contributing](CONTRIBUTING.md) · [Roadmap](ROADMAP.md) · [Changelog](CHANGELOG.md)

No users, stars, community contributions, adoption metrics or eligibility claims are invented. MIT terms and original notices are retained in [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
