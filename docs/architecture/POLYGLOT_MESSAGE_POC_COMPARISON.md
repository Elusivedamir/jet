# Polyglot message PoC comparison and release boundary

**Scope:** source-level comparison of the Node, Go and Kotlin message-delivery prototypes on PR branch `poc/realtime-delivery-and-polyglot-2026-11-27`. These implementations are experiments, not interchangeable production services. A passing shared contract/crash harness does not establish feature parity or production readiness.

## Current implementation boundary

| Capability | Node TypeScript | Go | Kotlin / Spring |
|---|---|---|---|
| PostgreSQL message + outbox transaction | Yes | Yes | Yes |
| Sender-scoped idempotency | Yes | Yes | Yes |
| Conversation sequence | Yes | Yes | Yes |
| Worker claim with `SKIP LOCKED` and lease fencing | Yes | Yes | Yes |
| Default outbox worker: poll / batch / concurrency / lease | 250 ms / 40 / 4 / 30 s | 250 ms / 40 / 4 / 30 s | 250 ms / 40 / 4 / 30 s |
| CI benchmark profile: poll / batch / concurrency / lease / max DB pool | 250 ms / 120 / 12 / 30 s / 30 | 250 ms / 120 / 12 / 30 s / 30 | 250 ms / 120 / 12 / 30 s / 30 |
| Recipient inbox and acknowledgement | Yes | Yes | Yes |
| HTTP send/history/SSE/ack PoC | Yes | Yes | Yes |
| Canonical decimal cursor validation (including no leading zeroes) | Yes | Yes | Yes |
| JSON `{ "error": "..." }` envelope for shared tested failures | Yes | Yes | Yes |
| Authentication boundary | Node issues and validates bearer sessions | Validates shared Node-issued bearer sessions; no credential issuance endpoints | Validates shared Node-issued bearer sessions; no credential issuance endpoints |
| General API rate limiting | Shared PostgreSQL HMAC token buckets; broader route-specific budgets | Shared PostgreSQL HMAC token buckets for IP, account and message writes | Shared PostgreSQL HMAC token buckets for IP, account and message writes |
| Group/multi-recipient delivery | Broader product-oriented schema and application logic | Exactly one recipient in the tested PoC | Exactly one recipient in the tested PoC |
| Business, contacts, channels and consent workflows | Present as Node PoC features | Out of scope | Out of scope |
| SSE connection admission / per-account stream cap | Shared PostgreSQL expiring leases plus in-process guard | Process-local global/account/IP guard | Not implemented |

## Security findings and required gates

1. **Do not expose Go or Kotlin HTTP PoCs publicly.** Both now validate Node-issued bearer sessions against the shared `accounts` / `sessions` tables, but neither issues credentials nor owns the full session lifecycle. Their `X-Test-Account` shim is disabled by default and accepted only with `JETSON_ALLOW_TEST_IDENTITY=true` outside `NODE_ENV=production`; CI exercises bearer validation and verifies that spoofed headers receive HTTP 401 when the shim is disabled. Complete credential issuance, token rotation/revocation, and deployment hardening before public use.
2. **Keep rate-limit policy parity under review.** Node, Go and Kotlin now use the same PostgreSQL HMAC bucket schema and key derivation for transport-peer IP, authenticated-account and message-write budgets. Node still has additional route-specific budgets for contacts, channels, searches, CRM and membership changes; those are not yet implemented in the narrow Go/Kotlin PoCs. All three fail closed when the shared limiter is unavailable. Production requires the same `RATE_LIMIT_HASH_SECRET` (at least 32 bytes) across services.
3. **SSE resource controls are incomplete and asymmetric.** Node now has shared PostgreSQL expiring admission leases (serialized with a transaction advisory lock), an in-process guard, a 15-minute stream lifetime, sequential polling, backpressure-triggered close and SIGTERM drain. Lease keys are HMAC digests and active leases renew every 10 seconds with a 30-second TTL. Slow-reader and real multi-process HTTP/SSE integration tests remain open; trusted-proxy identity rules also need deployment-specific configuration. Go now has process-local global/account/IP caps and a 15-minute stream lifetime, but those counters are not shared across replicas. It bounds response writes with a 10-second deadline and polls sequentially; slow-reader and multi-process HTTP/SSE integration tests remain open. Kotlin still has no equivalent connection cap. Request token buckets alone do not bound concurrent open streams.
4. **Align message contracts before service substitution.** Go and Kotlin currently implement the narrow one-recipient delivery PoC. Node has additional product schema and workflows. Define versioned request/response/event schemas and compatibility tests before routing the same production traffic across languages.
5. **Keep the public campaign dispatcher disabled.** The Node PoC has a global kill switch and global/per-business dispatch budgets, but billing/entitlement, explicit confirmation, adaptive abuse controls, moderation and legal/product launch approvals remain separate prerequisites.

## Latest exact-head CI (2026-12-06)

All three workflows ran against branch head `c1878e371c66f0f307d52c5d6e2331b2713130e2`:

- Node: [run 47656827955](https://github.com/Elusivedamir/jet/actions/runs/47656827955) — **success**, 65/65 PostgreSQL integration tests; artifact [15991156102](https://github.com/Elusivedamir/jet/actions/runs/47656827955/artifacts/15991156102).
- Go: [run 47656827952](https://github.com/Elusivedamir/jet/actions/runs/47656827952) — **success**, including SSE admission unit tests; artifact [15990563866](https://github.com/Elusivedamir/jet/actions/runs/47656827952/artifacts/15990563866).
- Kotlin: [run 47656827916](https://github.com/Elusivedamir/jet/actions/runs/47656827916) — **failed only at the conservative license-policy gate**; artifact [15990547982](https://github.com/Elusivedamir/jet/actions/runs/47656827916/artifacts/15990547982). The Kotlin technical compilation, 9 PostgreSQL integration tests, crash/restart and benchmark stages passed; `jakarta.annotation-api:2.1.1` remains REVIEW_REQUIRED.

Node and Go are green on this exact branch head. Kotlin is technically passing its exercised runtime tests but remains policy-blocked; do not treat the combined polyglot matrix as fully green.

## Validation already present

The shared CI workflow exercises the three language implementations against PostgreSQL and runs common delivery/recovery probes. The v1 harness checks canonical decimal cursor syntax (including rejection of leading zeroes), exact large-cursor handling, SSE `Last-Event-ID` precedence over `after` (including rejection of an invalid header rather than fallback), the JSON error envelope for shared 400/403/409 failures, valid Node-issued bearer sessions, and rejection of caller-controlled test identity when the shim is disabled. The API limiter uses HMAC-SHA256 bucket keys with a common PostgreSQL upsert contract; CI scales budgets only in test mode. Error message text is diagnostic and is not a stable machine code. Each language also has implementation-specific tests.

The runtime defaults are aligned at 250 ms polling, batches of 40, four concurrent dispatches and 30-second leases. For CI, all three are now run with the same explicit profile: **250 ms polling / batch 120 / concurrency 12 / 30-second lease / PostgreSQL pool maximum 30**. Go reads these values from environment variables and sets pgxpool MaxConns; Kotlin reads the worker values from environment variables and sets Hikari maximum pool 30 (minimum idle 4); Node uses the same CI profile.

The aligned run completed at commit `dfc6853615f1d09d86844b70eb90ac16020c74ed`:
- Node: [run 47087705473](https://github.com/Elusivedamir/jet/actions/runs/47087705473), artifact `15709477897`
- Go: [run 47087705356](https://github.com/Elusivedamir/jet/actions/runs/47087705356), artifact `15710276328`
- Kotlin: [run 47087705341](https://github.com/Elusivedamir/jet/actions/runs/47087705341), artifact `15709177415`

All three passed compilation, PostgreSQL integration, the shared v1 contract, and all three hard crash/restart cases. Node and Go workflows completed successfully. Kotlin's technical tests and benchmark passed; its workflow remains non-green only at the conservative license gate for `jakarta.annotation-api:2.1.1`.

### Fixed-queue outbox drain

The harness seeds exactly 5,000 pending deliveries before any concurrent API load, then measures the worker with no concurrent HTTP requests.

| Metric | Node | Go | Kotlin |
|---|---:|---:|---:|
| Completed from 5,000 | 5,000 | 5,000 | 5,000 |
| Drain time | 14.49 s | 10.66 s | 11.60 s |
| Drain throughput | 344.97/s | 468.91/s | 430.92/s |
| p95 completion latency | 14.04 s | 10.20 s | 11.17 s |
| Terminal failures | 0 | 0 | 0 |

### Concurrent API soak

This is a 30-second, concurrency-16 saturation test, not a fixed offered-rate test. Each runtime therefore accepts a different amount of work.

| Metric | Node | Go | Kotlin |
|---|---:|---:|---:|
| Successful API requests/s | 340.76 | 1,252.31 | 980.75 |
| Soak p95 latency | 142.0 ms | 40.5 ms | 57.4 ms |
| API request errors | 0 | 0 | 0 |
| Peak server RSS | 117.6 MiB | 22.0 MiB | 307.8 MiB |
| Pending outbox rows after soak | 1,026 | 23,664 | 16,757 |

**Interpretation:** under this one hosted-runner execution, Go had the highest measured fixed-queue drain rate, Kotlin was close behind, and Node was lower. The API saturation numbers also differ materially, but should not be read as a stable language ranking: Node and Kotlin ran on an Azure Linux host while Go ran on an AWS Linux host, despite all reporting four logical CPUs. The 16-client soak is saturation-driven rather than fixed-rate, so faster API acceptance creates a larger pending outbox backlog. The RSS figures are process-only and exclude PostgreSQL. These are engineering signals, not production capacity or SLO evidence.

The next benchmark improvement is a fixed offered-load API test (same scheduled request rate for all three), with queue age and PostgreSQL pool-wait measurements. Keep the fixed-queue drain and API soak as separate results.


Treat CI as evidence for the tested scenarios only; it is not evidence of production authentication, SSE capacity, cross-language feature parity, or a completed security review.

## Next engineering sequence

1. Extend the existing v1 contract to cover the remaining request, response, and event-envelope details before any service substitution.
2. Expand automated schema/contract conformance tests beyond the currently exercised one-recipient message flow.
3. Introduce a shared authentication and authorization boundary before enabling Go/Kotlin HTTP services outside isolated test environments.
4. Add equivalent SSE admission and connection/resource budgets to Go/Kotlin if retained, and complete slow-client and multi-process HTTP/SSE tests for Node.
5. Run cross-language load, failover and replay tests against the same PostgreSQL contract.
6. Keep release and campaign-dispatch gates closed until security, legal and product approvals are recorded.
