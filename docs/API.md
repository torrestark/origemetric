# Implemented API — 0.4.1

Fetch router shared by Worker and Node. Machine-readable contract: ../API_SPEC.yaml. Values are integer cents, time is UTC ISO-8601. Error responses contain a human-readable error; no server stack or secret. Browser sessions use HttpOnly trk_session cookies; same-origin mutations use X-Requested-With: Tracker. Bearer sessions are supported for API clients. Private-preview access is an additional separate cookie.

## Authentication

POST /api/auth/register {email,password,name?,account_name?}; POST /api/auth/login {email,password}; POST /api/auth/logout; GET /api/me. Registration/login set the cookie. Reset: POST /api/auth/forgot-password {email} always uses the same account-existence-neutral response; external delivery requires a configured provider and has not been verified. POST /api/auth/reset-password {token,password}; POST /api/auth/change-password {current_password,new_password}; POST /api/auth/revoke-sessions; DELETE /api/account {password}. Account deletion is permanent: clients must obtain deliberate user confirmation.

## Public write surfaces

POST /api/collect?k=<public_key> with {public_key,visitor_id?,tracking?,url?,referrer?,event_name?,event_id?,events?}. CORS origin must match that dashboard's exact origin list. Batch maximum 20 events; body 64 KiB. OPTIONS is collector-only. Public keys are not secret credentials and do not stop fabricated server traffic.

POST /api/ingest/orders requires x-api-token; standard generic payload: {order_id,status,amount_cents,currency?,visitor_id?,customer?,tracking?,conversion?,isTest?}. isTest returns saved:false without a financial order or CAPI. Approved real events may carry conversion {consent:true,event_source_url,user_agent,fbp?,fbc?}; never fabricate browser context. Missing consent/context stays internal. Native test-mode provider events are test-only. Other mutating API bodies are capped at 256 KiB before JSON parsing.

POST /api/webhooks/{gateway}: generic, hotmart, kiwify, stripe, shopify and provisional generic-envelope kirvano/yampi families. x-api-token identifies a dashboard, or dashboard_id selects the configured signature endpoint. The latter requires the configured signature/secret. Secrets are per-dashboard and encrypted. Disabled generic/dedicated endpoints are rejected. Stripe verifies its v1 timestamp/signature; Shopify Base64 HMAC, Hotmart Hottok and Kiwify configured HMAC are tested locally with synthetic signed fixtures. No external supplier validation is implied. Partial refunds and Shopify refund-resource-only payloads return reconciliation errors.

## Dashboard scope

/api/dashboards creates a project for an owner/admin account. All /api/dashboards/{dashboardId} routes require account membership and return 404 for a different tenant.

GET base / PATCH base: settings. GET summary accepts from,to,platform,campaign,ad,status,search,model. model is last_touch,first_touch,linear; reports exceeding bounded multi-touch budgets return 422 rather than silent partial results. Financial totals aggregate approved orders; refunded/chargeback states are separate. ROI based on ad spend and ROI including other costs are separate fields; divide-by-zero is null.

GET orders/events; GET orders/{orderId} inspector; GET usage/diagnostics; GET export/orders.csv, export/campaigns.csv; GET export/full.json requires admin. CSV escaping/unsafe formula prefixes are guarded. Owner/admin manages members, api-tokens (+ /{tokenId}/revoke), ad-accounts (+ /{accountId} DELETE and /meta-sync POST), integrations and webhooks settings. Member writes operational spend; viewer is read-only. Roles apply account-wide, not per-dashboard. Owner membership cannot be demoted/removed by member upsert.

GET deliveries returns sanitized job statuses and sync state; POST deliveries/{deliveryId}/retry and deliveries/retry-all require admin and only requeue terminal jobs. POST privacy/export and privacy/erase require admin; local erasure does not recall provider transmissions or certify complete regulatory compliance.

## Meta and preview

POST meta/oauth/start creates state for the authenticated admin; GET /api/meta/oauth/callback requires the same app user and a single-use state. POST meta/discover-token, meta/select-accounts and DELETE meta/connection operate within the dashboard. Clients use official Graph HTTP endpoints and a configured API version. Mock transports are test-only. Default private staging blocks all outbound Meta routes/jobs with EXTERNAL_INTEGRATIONS_DISABLED=true.

PRIVATE_PREVIEW=true applies before every private route/static asset. Without required secrets: 503. Without valid signed preview cookie: 401 with unlock form. POST /__preview/unlock accepts a same-origin URL-encoded form key; sets an expiring HttpOnly preview cookie. This shared review gate is not an individual user session or enterprise SSO.
