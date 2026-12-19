# Independent audit — v0.4.1 candidate

Baseline: supplied v0.4.0 package, 1,331,289 bytes / 116 entries, SHA-256 AB8636AC3FBA1D20FF7B759C346940065439D08E88933F491BB12D959E30E1E4. The archive was preserved and safely extracted in an isolated folder. Code was continued rather than recreated. The publication copy excludes historical/private handoff files, old research/commercial references and an unused legacy prototype.

## Observed baseline

The supplied test suite was rerun before edits: 22/22 tests passed and TypeScript was clean. That did not cover every edge case claimed in the package's reports. Gateway/Meta tests used local fixtures and mocked outbound Meta transport; no real provider event or customer data was used.

## Corrections verified by independent checks

| Finding | Corrected behavior |
|---|---|
| Strict-consent script decorated links before consent; revocation left in-memory IDs and rewritten links | No propagation before grant; revocation restores links, clears identifiers and blocks further sends |
| Stripe completed checkout with unpaid payment status was counted approved | It remains pending until an authoritative paid event |
| Stripe/Shopify native test markers additionally required custom isTest | Native test markers are sufficient to prevent commercial persistence/CAPI |
| Partial refunds/refund resources were treated as complete order refunds | Explicit reconciliation error; no guessed full financial reversal |
| Cookie custom header could override a contradictory Origin | Contradictory Origin is rejected |
| OAuth completion was not tied to the current app user | Same authenticated initiating user required; another user cannot consume the state |
| Worker created a new in-memory limiter for every request | One limiter is shared per isolate; persistent auth limits remain SQL-backed |
| Direct Node server trusted supplied forwarding-IP headers | Direct Node mode uses socket identity instead |
| Request-body caps covered only certain routes | Streaming cap precedes JSON handling on every mutating API route |
| Delivered CAPI payload still retained identity hashes after subject erasure | Delivered evidence stays, payload is scrubbed; queued work is cancelled; current consent is rechecked before dispatch |
| Campaign ID collisions across networks merged spend | Keys include normalized network; Meta aliases still reconcile |
| Multi-touch report issued queries for every order and silently truncated results | Batched scoped query, explicit budgets and error instead of partial report |
| Nested Meta usage headers did not reach thresholds; discovery silently stopped after a page budget | Deep usage traversal and explicit incomplete-pagination failure |
| Logout stayed in registration mode and retained UI session state | Returns to login, clears session data and stops refresh timer |
| PostgreSQL money columns were 32-bit integers unlike SQLite | Fresh-install schema uses BIGINT; a 3-billion-cent fixture passed embedded PostgreSQL |
| Initial cloud upload could expose public signup/assets | Private preview is fail-closed; all assets pass gate; external integrations disabled |

## Independent evidence

- **35 automated tests passed** with TypeScript clean, including original regression assertions and 13 new independent tests. SQLite is real local SQL; PostgreSQL coverage is embedded PGlite, including linear attribution SQL. CAPI/OAuth use mocked transport inside tests only.
- **67 upstream browser checks rerun** against Wrangler local Worker/D1/Queues and nine new screenshots. Synthetic fixtures only. The 50-request collector burst at concurrency 10 returned no errors; observed p50 183 ms, p95 282 ms, max 283 ms. These are local wall times, not CPU measurements or free-tier capacity claims.
- **21 separately authored browser checks passed** against the fail-closed private preview: anonymous denial, unlock, real registration/login/logout UI, scoped CORS, consent grant/revoke, checkout propagation, isTest, known financial totals, attribution, external-integration blocking, two accounts and viewer permissions. No JavaScript/CSP errors were observed in that path.
- Five migrations applied in a separate local D1 instance for private preview. Wrangler dry-run built the restricted Worker (about 219 KiB raw / 50 KiB gzip at the measured stage); a dry-run is not deployment.
- Public source is prepared with ignored secret/local state, original license notices and noreply commit metadata. Actual public publication and hosted CI/release require separate verification; no historical external contributors/adoption are claimed.

## Scope and unresolved evidence

This was a defensive source/functional audit of the owned project with local fixtures. No exploit development, intrusion reproduction, customer datasets, live ads, stores or payments were used. No Meta/gateway production request was made. Docker, TCP PostgreSQL, external password-reset delivery, provider-owned sandbox integration, hosted CPU/capacity and backup restoration remain unverified. CI definitions and release automation are prepared code, not proof that GitHub has run them. See LIMITATIONS.md and STATUS_REPORT.md.
