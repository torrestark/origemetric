# Evidence boundaries and known limits

All current checks use local SQLite, local Worker/D1/Queue simulation, browser fixtures or embedded PostgreSQL PGlite. No production/ad/customer/payment assets were used. Meta/provider transport mocks prove payload/behavior locally, not account permissions or delivery to external providers. No external gateway receipt, Meta Test Events delivery, OAuth App Review, public deployment or public release is implied by prepared files.

Docker is unavailable on the audited workstation. Compose, PostgreSQL via TCP/pg and backup/restore are unverified. The clean-install schema is not an upgrade procedure for existing PostgreSQL databases.

The software requires separate operational review before public multi-user hosting: actual Cloudflare CPU/capacity, backup recovery, credential lifecycle, alerts and complete retention/erasure inventory. Preview access is shared-key review access, not SSO. Login/registration limits combine persistent SQL with memory per isolate; anonymous collector limits are per-isolate and are not a distributed DDoS shield. Direct Node mode ignores incoming forwarded-IP headers; deploying behind a proxy requires an explicit trusted-proxy design.

CAPI has 5 attempts, backoff with jitter and durable terminal status. The next Cron can be 30 minutes later; a sub-5-minute delivery SLO is not proven. Each drain processes at most 10 jobs; each automatic schedule considers at most 20 accounts. Large backlogs require fairness/lease/wakeup improvements. Timeouts may require resending the same stable event ID; no exactly-once network guarantee. Revocation/erasure cannot retract an already transmitted or in-flight provider event. Provider-owned deletion remains outside the local erasure operation.

Stripe delayed checkout is pending until paid. Test-mode Stripe/Shopify events are ignored as commercial sales. Partial refunds and Shopify refunds/create resources are rejected with a reconciliation error; use a verified full-order/full-refund snapshot. Kirvano/Cakto/PerfectPay/Yampi/Cartpanda compatibility is generic-envelope compatibility, not a certification of each provider's signatures, payment semantics or fields. No gateway has been externally validated here.

PT/EN interface, privacy controls and account-wide role model are implemented, but no GDPR/LGPD certification, 2FA, verified password-reset delivery or enterprise authorization model is claimed. No users, stars or third-party contributions were verified; no program eligibility is guaranteed.
