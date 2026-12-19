# Security policy

The v0.4.1 audit candidate is the currently reviewed line. It is early-stage software, not certified production infrastructure. Security fixes are prioritized for the current line; no support window or response SLA is guaranteed.

Do not post secrets, customer data, exploit payloads or active incidents in public issues. If GitHub private vulnerability reporting is enabled, use the repository's Security tab to report privately. Otherwise contact the maintainer through their GitHub profile to arrange a private channel, without including sensitive details in a public message.

Default staging deployment templates require a shared preview access key plus individual application login. The preview gate is intended for a small review team, not as a substitute for organizational SSO or Cloudflare Access. Rotate APP_SECRET only with a migration plan: existing encrypted credentials become unreadable. Rotate PREVIEW_ACCESS_KEY to invalidate preview cookies. Individual sessions, webhook tokens and role permissions remain separate.

Known limits: no TOTP/2FA, no verified external password-reset email delivery, no production CPU/capacity measurement, no proven Docker/TCP run, no verified backup/restore, and incomplete operational data lifecycle coverage. A network request already in flight cannot be recalled by a later consent revocation or erasure. CAPI retries preserve event IDs; exactly-once delivery over a network cannot be guaranteed. See docs/LIMITATIONS.md and docs/AUDIT.md.
