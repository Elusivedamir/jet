# API rate limiting baseline

**Status:** implemented in the Node.js / TypeScript PoC; static abuse-control baseline, not a complete anti-abuse system.

## Enforcement

Every request under `/v1/*` consumes a PostgreSQL-backed token bucket. The bucket row is updated atomically with `INSERT ... ON CONFLICT DO UPDATE`; concurrent server processes therefore share the same budget rather than keeping independent in-memory counters. Bucket identifiers are keyed HMAC-SHA-256 digests.

| Request class | Key scope | Burst capacity | Refill |
|---|---|---:|---:|
| Registration and login | Transport peer IP | 10 | 0.1 requests/sec |
| Other API requests, pre-authentication | Transport peer IP | 300 | 10 requests/sec |
| Authenticated API requests | Account ID | 120 | 2 requests/sec |
| Message send and forward | Account ID, separate bucket | 30 | 1 request/sec |
| Contact requests and group creation | Account ID, route-specific bucket | 5 | 1 request/minute |
| Channel creation | Account ID, route-specific bucket | 3 | 1 request/5 minutes |
| Campaign draft creation | Account ID, route-specific bucket | 5 | 1 request/minute |
| User search | Account ID, route-specific bucket | 20 | 1 request/3 seconds |
| Channel and message search | Account ID, route-specific bucket | 30 | 1 request/2 seconds |
| Group-member and channel-admin additions | Account ID, route-specific bucket | 5 | 1 request/minute |
| Channel joins | Account ID, route-specific bucket | 10 | 1 request/30 seconds |
| CRM customer and note creation | Account ID, route-specific bucket | 30 | 1 request/10 seconds |
| CRM customer status update | Account ID, route-specific bucket | 60 | 1 request/second |
| Contact-request responses | Account ID, route-specific bucket | 20 | 1 request/3 seconds |
| Group/channel membership changes | Account ID, route-specific bucket | 10 | 1 request/10 seconds |
| Conversation pin changes | Account ID, route-specific bucket | 20 | 1 request/5 seconds |
| Message reactions | Account ID, route-specific bucket | 60 | 1 request/second |

- A denied request returns HTTP 429, a `Retry-After` header and a machine-readable retry delay.
- Set `RATE_LIMIT_HASH_SECRET` to the same high-entropy secret on every application instance. Outside production, if omitted, the PoC derives the HMAC key from `DATABASE_URL`; production startup fails unless `RATE_LIMIT_HASH_SECRET` is set to at least 32 bytes. Keep the same secret on every instance and rotate it deliberately because rotation resets bucket identity.
- If the limiter cannot reach PostgreSQL, the request fails closed with HTTP 503. It is not silently allowed.
- The isolated CI throughput harness sets `JETSON_TEST_RATE_LIMIT_SCALE=1000` only under `NODE_ENV=test`; production ignores this setting and uses the committed static budgets.
- `GET /healthz` is exempt so orchestration can still inspect process health.
- Old bucket rows are opportunistically pruned after 256 consume operations; the cleanup is not part of the decision path.
- The limiter uses `req.socket.remoteAddress`. It does not trust `X-Forwarded-For` or other forwarding headers. A deployment behind a reverse proxy must define and enforce a trusted-proxy boundary before client-IP forwarding can be used.

## SSE connection admission (Node PoC)

Long-lived event streams use a separate shared lease table, `sse_connection_leases`, in addition to the request token buckets. Admission is serialized with a PostgreSQL transaction-scoped advisory lock so concurrent Node replicas make one atomic global/account/peer decision.

- Defaults: 1000 total streams across Node replicas, 5 per account and 20 per transport-peer IP.
- Each lease expires after 30 seconds and is renewed every 10 seconds while its stream is active. Expired leases are pruned during new admission; a hard process crash therefore releases capacity after the TTL.
- Account and peer keys are HMAC-SHA-256 digests using `RATE_LIMIT_HASH_SECRET`; raw identifiers are not stored in the lease table. All Node replicas must share the same secret. Coordinate secret rotation because it changes account/peer lease identity while old leases remain until expiry.
- Per-account and per-peer exhaustion returns HTTP 429; global exhaustion or a PostgreSQL admission failure returns HTTP 503. The admission store fails closed.
- The in-process guard is defense in depth. The shared PostgreSQL lease is the cross-replica quota.
- The peer key is `req.socket.remoteAddress`; forwarded headers are not trusted. Reverse-proxy deployments must establish a trusted-proxy boundary before deriving a client IP from forwarded headers.
- Go and Kotlin comparison PoCs do not yet implement this connection-admission mechanism.

The Node integration tests exercise concurrent admissions through independent store instances, global/account/peer caps, lease renewal, expiry, release and HMAC-only key storage. Full multi-process HTTP/SSE and slow-reader load tests remain open.

## Verification

The Node test suite covers concurrent claims against one shared bucket, refill behavior including fractional token preservation after a denial, keyed HMAC identifier storage and production secret validation. The production-mode HTTP integration step also verifies the account-scoped contact-request burst limit (sixth request returns 429 with `Retry-After`) and proves that changing `X-Forwarded-For` cannot rotate around the transport-peer IP bucket.

## Explicit limitations / next controls

This is static request shaping, not adaptive abuse detection. It does not yet include device reputation, account-age weighting, behavioral anomaly detection, adaptive per-route policies, CAPTCHA/challenges, moderation queues, spam-content classification, or automated sanctions. It also does not replace the per-username failed-login throttle in `auth_login_limits`.

Do not expose public campaign sending on the strength of this limiter alone. Billing/entitlement activation, explicit user confirmation, campaign scheduling, adaptive abuse controls, content moderation, alerting and operator response procedures remain prerequisites.
