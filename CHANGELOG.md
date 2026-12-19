# Changelog

## 0.4.1 — audit candidate, 2026-12-19

Continues the supplied 0.4.0 source package; no project recreation. Public project name: Origemetric. Publication/release status must be verified separately.

- Added independent regression coverage for consent, test-mode gateways, delayed Stripe payments, money validation, scoped financial attribution, OAuth session binding, CAPI consent/erasure and private staging.
- Fixed tracking propagation before consent and after revocation; restored original checkout URLs and refreshed the public visitor ID.
- Corrected Stripe unpaid checkout handling and Stripe/Shopify test markers; partial refunds/refund-only resources now fail explicitly for reconciliation.
- Bound OAuth completion to the initiating app user; strengthened contradictory-Origin rejection and streaming body caps.
- Reused the Worker's isolate rate limiter; ignored untrusted client-IP forwarding headers in direct Node hosting.
- Scrubbed delivered CAPI job payloads on subject erasure; checked current consent before dispatch; retained truthful job status on webhook replay.
- Separated campaign keys by network and replaced multi-touch N+1 SQL queries with a bounded batch query; added explicit report-budget errors.
- Added fail-closed private preview and disabled external integrations for staging. Fixed logout/login state cleanup.
- Corrected fresh PostgreSQL money fields to BIGINT (verified with a >32-bit cent fixture) and prepared a disposable TCP smoke/CI job; Docker execution remains unverified.
- Prepared PT/EN documentation, contribution/security policies, CI, release workflow, sanitized real screenshots and local audit evidence.

## 0.4.0 — supplied baseline

Bilingual interface, HttpOnly sessions, privacy controls, gateway adapters, Meta OAuth/discovery and multi-touch were present. The supplied 22-test suite and 67 browser checks were rerun locally before/after review. Provider production validation was not part of that baseline.
