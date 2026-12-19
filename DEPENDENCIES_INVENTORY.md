# Dependency inventory

Original TypeScript/JavaScript code is continued from the supplied MIT source package; its notices remain in LICENSE. No proprietary or AGPL/source-available source was copied into the publication tree. An unused legacy prototype and historical research/handoff files are excluded from this distribution.

Only pg is a runtime npm dependency for PostgreSQL. Workers/D1 and Node/SQLite use platform APIs. The remaining direct dependencies are development/test tools. Versions/licenses were read from the installed package manifests after a lockfile install:

| Package | Installed version | Declared license |
|---|---|---|
| pg | 8.23.1 | MIT |
| typescript | 5.9.3 | Apache-2.0 |
| wrangler | 4.176.0 | MIT OR Apache-2.0 |
| @cloudflare/workers-types | 4.20260702.1 | MIT OR Apache-2.0 |
| @electric-sql/pglite | 0.6.3 | Apache-2.0 |
| @playwright/test | 1.66.1 | Apache-2.0 |
| @types/node | 22.20.8 | MIT |
| @types/pg | 8.23.1 | MIT |

The lockfile fixes exact dependencies. Complete third-party notices/licenses ship with their npm packages. Development-tool transitives can include native/image components with their own notices (including LGPL); they are not copied into the source release or Worker application source. No node_modules, dependency binary, compiled build or credential is part of the source ZIP. See THIRD_PARTY_NOTICES.md and docs/validation/direct-licenses.json.
