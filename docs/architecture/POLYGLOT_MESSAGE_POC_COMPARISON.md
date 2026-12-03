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

The runtime defaults are aligned at 250 ms polling, batches of 40, four concurrent dispatches and 30-second leases. The CI benchmark profile intentionally overrides all three runtimes to 250 ms / 120 / 12 / 30 s and a 30-connection database pool. The first fixed-queue benchmark run exposed a CI configuration mismatch: Node already used that larger profile, while Go and Kotlin remained at runtime defaults. Its 5,000-row drain results (Node 353.73/s, Go 159.93/s, Kotlin 149.73/s) are therefore not a valid language comparison. Go and Kotlin now read the same worker/pool settings from environment variables, and CI is rerunning the benchmark on the common profile.
- Node: [run 47057913581](https://github.com/Elusivedamir/jet/actions/runs/47057913581), artifact `15696267011`
- Go: [run 47057913500](https://github.com/Elusivedamir/jet/actions/runs/47057913500), artifact `15696661733`
- Kotlin: [run 47057913559](https://github.com/Elusivedamir/jet/actions/runs/47057913559), artifact `15696695760`

All three passed the hard crash/restart suite and shared API contract. Go and Node workflow jobs completed successfully. Kotlin's compile, PostgreSQL integration, crash/restart and benchmark steps passed; the job remains non-green only because the conservative license gate flags `jakarta.annotation-api:2.1.1` for legal review.

| Metric from the 30-second concurrent API soak | Node | Go | Kotlin |
|---|---:|---:|---:|
| Successful API requests/s | 418.24 | 832.68 | 1,330.95 |
| Soak p95 latency | 110.1 ms | 28.1 ms | 29.5 ms |
| API request errors | 0 | 0 | 0 |
| Peak server RSS | 103.9 MiB | 18.7 MiB | 394.7 MiB |
| Outbox rows completed by snapshot | 11,152 | 4,725 | 4,530 |
| Outbox rows still pending by snapshot | 2,548 | 21,381 | 36,516 |
| Completed delivery p95 | 6.51 s | 26.12 s | 25.11 s |

**Interpretation:** these numbers expose a throughput/queue-balance problem, not a clean language ranking. The API soak is open-loop only in the sense that it drives a fixed concurrency of 16; each runtime accepts a different number of messages, so Go and Kotlin create much more outbox work during the same 30-second window. Their pending counts therefore cannot be compared as if the workers had received an identical queue. The hosted runners also differ in kernel/cloud host despite the same logical CPU count. The run confirms the four-way bounded worker configuration is functioning, but does not isolate worker-only drain capacity. Before choosing a server based on these results, add a fixed offered-load test and a separate pre-seeded outbox-drain test with identical queue depth and database pool limits. Report API throughput and worker drain separately, plus queue age and pool wait metrics.

A fresh same-commit run is required to compare throughput, latency, memory and outbox drain behavior. Even after alignment, hosted-runner measurements are directional only, not production capacity or SLO evidence.

Treat CI as evidence for the tested scenarios only; it is not evidence of production authentication, SSE capacity, cross-language feature parity, or a completed security review.

## Next engineering sequence

1. Extend the existing v1 contract to cover the remaining request, response, and event-envelope details before any service substitution.
2. Expand automated schema/contract conformance tests beyond the currently exercised one-recipient message flow.
3. Introduce a shared authentication and authorization boundary before enabling Go/Kotlin HTTP services outside isolated test environments.
4. Define and enforce connection/resource budgets for SSE, including slow-client tests.
5. Run cross-language load, failover and replay tests against the same PostgreSQL contract.
6. Keep release and campaign-dispatch gates closed until security, legal and product approvals are recorded.
