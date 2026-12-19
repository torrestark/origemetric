# Origemetric v0.4.1

Early-stage open-source campaign attribution and marketing operations, continued from the v0.4.0 codebase. PT/EN dashboard, UTM collector, authenticated order ingestion, scoped reporting and real Meta HTTP clients with durable jobs.

This audit adds independent regressions and fixes consent propagation, test-mode gateway handling, unpaid Stripe checkouts, OAuth session binding, request caps, CAPI consent/erasure, cross-network campaign identity, multi-touch SQL scaling and private-preview access. See CHANGELOG.md and docs/AUDIT.md.

Local evidence: 35 automated tests, clean TypeScript, 67 rerun browser checks and 21 independent browser checks; SQLite, Worker/D1/Queue simulation and embedded PostgreSQL PGlite. Screenshots use synthetic fixtures. No external Meta/gateway delivery, production deployment, adoption metrics or complete legal/security certification is claimed. Docker/TCP and operational capacity remain separate validations. The source includes tests and CI; the public repository/release and hosted CI results must be verified at publication time.

MIT license, original notices preserved. Read SECURITY.md, docs/LIMITATIONS.md and docs/CLOUDFLARE.md before hosting. Staging defaults to closed access and disabled external integrations.
