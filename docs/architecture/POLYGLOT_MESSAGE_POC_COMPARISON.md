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
| Recipient inbox and acknowledgement | Yes | Yes | Yes |
| HTTP send/history/SSE/ack PoC | Yes | Yes | Yes |
| Canonical decimal cursor validation (including no leading zeroes) | Yes | Yes | Yes |
| JSON `{ "error": "..." }` envelope for shared tested failures | Yes | Yes | Yes |
| Production authentication | Session bearer tokens in Node PoC; production deployment hardening still open | No; spoofable `X-Test-Account` shim | No; spoofable `X-Test-Account` header |
| General API rate limiting | Shared PostgreSQL token buckets in Node | Not implemented in this PoC | Not implemented in this PoC |
| Group/multi-recipient delivery | Broader product-oriented schema and application logic | Exactly one recipient in the tested PoC | Exactly one recipient in the tested PoC |
| Business, contacts, channels and consent workflows | Present as Node PoC features | Out of scope | Out of scope |
| SSE connection admission / per-account stream cap | Not yet certified | Not yet certified | Not yet certified |

## Security findings and required gates

1. **Do not expose Go or Kotlin HTTP PoCs publicly.** Both derive identity directly from caller-controlled `X-Test-Account`; a client can impersonate another account. Replace the test shim with the shared production authentication/session contract and authorization middleware before deployment.
2. **Do not treat Node's rate limiter as a platform-wide control.** It is backed by PostgreSQL and shared across Node instances, but the Go and Kotlin services do not currently use that limiter. A deployment that routes traffic to those services bypasses Node's per-account budgets.
3. **SSE needs explicit resource controls.** All three prototypes can hold long-lived streams. Before public use, add connection admission limits, per-account and per-IP caps, bounded worker/thread usage, idle/disconnect handling, and load tests under slow clients. Request token buckets alone do not bound concurrent open streams.
4. **Align message contracts before service substitution.** Go and Kotlin currently implement the narrow one-recipient delivery PoC. Node has additional product schema and workflows. Define versioned request/response/event schemas and compatibility tests before routing the same production traffic across languages.
5. **Keep the public campaign dispatcher disabled.** The Node PoC has a global kill switch and global/per-business dispatch budgets, but billing/entitlement, explicit confirmation, adaptive abuse controls, moderation and legal/product launch approvals remain separate prerequisites.

## Validation already present

The shared CI workflow exercises the three language implementations against PostgreSQL and runs common delivery/recovery probes. The v1 harness now checks canonical decimal cursor syntax (including rejection of leading zeroes), exact large-cursor handling, and the JSON error envelope for the shared 400/403/409 cases. Error message text is diagnostic and is not a stable machine code. Each language also has implementation-specific tests.

The worker defaults are now aligned at 250 ms polling, batches of 40, four concurrent dispatches and 30-second leases. Earlier CI benchmark artifacts were collected before this alignment (Go/Kotlin processed batches serially while Node used four concurrent dispatches), so those measurements must not be used as a language-performance ranking. A fresh same-commit run is required to compare throughput, latency, memory and outbox drain behavior. Even after alignment, hosted-runner measurements are directional only, not production capacity or SLO evidence.

Treat CI as evidence for the tested scenarios only; it is not evidence of production authentication, SSE capacity, cross-language feature parity, or a completed security review.

## Next engineering sequence

1. Extend the existing v1 contract to cover the remaining request, response, and event-envelope details before any service substitution.
2. Expand automated schema/contract conformance tests beyond the currently exercised one-recipient message flow.
3. Introduce a shared authentication and authorization boundary before enabling Go/Kotlin HTTP services outside isolated test environments.
4. Define and enforce connection/resource budgets for SSE, including slow-client tests.
5. Run cross-language load, failover and replay tests against the same PostgreSQL contract.
6. Keep release and campaign-dispatch gates closed until security, legal and product approvals are recorded.
