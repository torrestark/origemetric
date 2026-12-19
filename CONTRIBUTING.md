# Contributing

Contributions are welcome; no external contribution history is claimed yet. Start with an issue describing the problem, scope and a reproducible example using synthetic data. Keep unrelated changes separate.

Use Node >=22.18. Run `npm ci --ignore-scripts`, `npm test` and `npm run typecheck`. For browser changes run the local Worker/D1/browser workflow documented in README; use separate disposable databases and fixtures. Add meaningful regression tests for changed behavior, especially permissions, tenant isolation, order idempotency and financial totals. Do not reduce existing assertions to make a test pass.

Never include real customer data, commercial screenshots, passwords, API tokens or production event payloads. Label fixtures explicitly. Provider mocks belong only in tests; no simulated result may be presented as real integration validation. Do not contact production ad accounts, payment providers or stores as part of a test.

Original contributions are accepted under the repository's MIT license. Preserve existing notices and identify any dependency or copied source with its origin/license. Do not copy proprietary interfaces or code. Use clear commits and a private/noreply email if desired. Pull requests should describe behavior, validation and known limits. Deployment and publication require explicit maintainer authorization; CI does not deploy automatically.
