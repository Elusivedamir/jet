# Production readiness and release gates

**Status: NO-GO — research PoC only.** This checklist is an operational gate, not a claim that the current prototypes are production services. A checkbox may be closed only when evidence exists on the exact release candidate. Passing the shared PoC harness does not waive any gate below.

**Scope:** Jetson Messenger backend and the Node/Go/Kotlin durable-message comparison. The owner-approved primary backend direction remains Node.js + TypeScript (ADR-0003). Go and Kotlin are comparison prototypes, not approved alternate production stacks.

## Gate summary

| Area | Current status | Evidence required to close |
|---|---|---|
| Primary stack | Node.js + TypeScript selected | Owner-approved ADR and release architecture |
| Authentication/session lifecycle | Partial; not production-certified | Credential flow, secure issuance, rotation, revocation, expiry, recovery and abuse tests |
| Authorization | PoC membership checks only | Complete resource/action matrix and negative tests for every endpoint |
| API abuse controls | Shared PostgreSQL HMAC buckets exist; policy parity incomplete | Route budgets, trusted proxy/IP rules, distributed load tests and operational tuning |
| SSE resource protection | Partial: Node shared PostgreSQL leases; Go process-local caps; Kotlin open | Slow-client/backpressure tests, multi-process HTTP validation, trusted-proxy identity and bounded resources |
| Message durability | PoC crash/restart scenarios exist | Release-candidate fault tests, retention policy and replay/duplicate semantics |
| Database operations | Open | Versioned migrations, backup/restore drills, retention, recovery objectives and runbooks |
| Observability | Open | Structured logs, metrics, traces, dashboards, alerts and incident runbooks |
| Deployment/secrets | Open | TLS, secret rotation, least privilege, hardened runtime and rollback |
| Security/legal review | Partial | Threat model, vulnerability remediation, license decisions and approvals |
| Performance/resilience | PoC benchmark only | Fixed offered-load tests, queue-age/pool-wait metrics, soak, failover and SLO approval |
| Product/release approval | Open | Explicit owner, product, legal and operational sign-offs |

## 1. Authentication and session lifecycle

- [ ] Select and document the production authentication authority and sign-in/recovery flows.
- [ ] Define token format, entropy, storage, expiry, rotation, revocation, logout and recovery semantics.
- [ ] Store only token digests; never log bearer credentials or secrets.
- [ ] Verify revoked, expired, malformed, replayed and cross-account tokens fail closed.
- [ ] Define device/session inventory and multi-device behavior.
- [ ] Ensure test identity shims are absent from production artifacts/configuration. X-Test-Account is not authentication.
- [ ] Verify all services share one documented trust boundary.

**Current evidence / limitation:** the PoCs validate bearer sessions against shared accounts/sessions data. Node has the broader session-issuing role; Go and Kotlin do not issue credentials. The test identity shim is disabled by default and guarded from production mode. This is not a complete production session lifecycle.

## 2. Authorization and tenant isolation

- [ ] Create an endpoint-by-endpoint authorization matrix for account, conversation, message, recipient, business and administrative resources.
- [ ] Check membership/ownership on reads, writes, acknowledgements, stream establishment and every subsequent stream read.
- [ ] Add cross-tenant IDOR tests using valid identifiers belonging to another account.
- [ ] Define role/permission changes, revocation propagation and administrative access audit.
- [ ] Ensure errors do not leak resource existence or private metadata.

**Current evidence / limitation:** shared tests cover a non-member history denial and recipient acknowledgement behavior for the narrow one-recipient flow. This does not establish full product authorization or tenant isolation.

## 3. API rate limiting and abuse resistance

- [ ] Define per-route, per-account, per-IP and per-business budgets from product and threat-model requirements.
- [ ] Document trusted reverse-proxy behavior; never trust arbitrary forwarded-IP headers.
- [ ] Test atomic budget enforcement across multiple instances and concurrent workers.
- [ ] Verify fail-closed behavior and define operator response when the limiter database is unavailable.
- [ ] Define response headers, retry behavior, observability and safe operator controls.
- [ ] Add payload-size, pagination, search-cost and expensive-operation budgets.
- [ ] Keep campaign dispatch disabled until billing, entitlement, confirmation, moderation, abuse and legal gates are approved.

**Current evidence / limitation:** the three PoCs use a shared PostgreSQL HMAC bucket contract for baseline IP/account/message-write limits. Node has additional route-specific budgets not fully represented in the narrow Go/Kotlin PoCs. A shared limiter is not a complete abuse-prevention program.

## 4. SSE and long-lived connection safety

- [ ] Enforce global, per-account and per-IP concurrent connection limits across all replicas.
- [ ] Validate shared lease behavior under real multi-process deployment, advisory-lock contention and coordinated HMAC-secret rotation.
- [ ] Add equivalent connection caps to Go/Kotlin if they remain deployment candidates.
- [ ] Bound file descriptors, goroutines/threads, buffers, per-client queues and database work.
- [ ] Define idle timeout, heartbeat, maximum stream lifetime and graceful shutdown.
- [ ] Test slow readers, disconnected clients, reconnect storms and repeated auth failures.
- [ ] Ensure slow consumers cannot cause unbounded memory growth or block message workers.
- [ ] Define stream admission response and retry/backoff guidance.
- [ ] Test cursor validation, Last-Event-ID precedence, replay boundaries and duplicate handling under reconnect races.

**Current evidence / limitation:** Node combines local admission counters with shared PostgreSQL expiring leases, serialized by a transaction-scoped advisory lock. Defaults are 1000 streams across Node replicas, 5 per account and 20 per transport-peer IP. Leases expire after 30 seconds and renew every 10 seconds; account/peer identifiers are HMAC digests. Node also has a 15-minute stream lifetime, sequential polling, backpressure-triggered close and SIGTERM drain. Integration tests exercise concurrent admissions across independent store instances, renewal, expiry and release. Go now has process-local global/account/IP caps (defaults 1000/5/20), a 15-minute stream lifetime, sequential polling and 10-second response write deadlines; its unit tests cover admission and release but not HTTP slow-reader behavior. Go limits multiply across replicas. A real multi-process HTTP/SSE deployment test, slow-reader load test and trusted-proxy identity configuration remain open. Kotlin still has no equivalent stream caps. Ordinary API token buckets do not bound concurrent open streams.

## 5. Message durability and worker recovery

- [ ] Define message states and user-visible semantics for accepted, queued, delivered, acknowledged, retried and terminally failed messages.
- [ ] Define retry schedule, maximum attempts, poison-message handling and dead-letter inspection/replay.
- [ ] Prove lease expiry/fencing prevents stale workers from committing after ownership changes.
- [ ] Test process kill, database interruption, network partition, delayed commits and lost HTTP responses on the release candidate.
- [ ] Define retention/deletion rules for messages, inbox, outbox, idempotency records and audit events.
- [ ] Ensure operator replay is authenticated, authorized, audited and idempotent.

**Current evidence / limitation:** transactional outbox, sender-scoped idempotency, sequence allocation, worker leases and hard crash/restart probes exist in the PoCs. Those tests cover specified failure cases only; they do not prove every operational failure mode or production delivery SLO.

## 6. PostgreSQL and data recovery

- [ ] Maintain reviewed, versioned production migrations and a tested rollback/recovery strategy.
- [ ] Use least-privilege database roles; separate migration, runtime and read-only observability credentials.
- [ ] Set and load-test connection pool limits across replicas and background workers.
- [ ] Configure encrypted backups, retention, access controls and off-site/account separation.
- [ ] Perform documented restore drills and verify data integrity and application startup.
- [ ] Set and demonstrate Recovery Point Objective (RPO) and Recovery Time Objective (RTO).
- [ ] Define replication/failover behavior, connection recovery and post-failover worker fencing.
- [ ] Define retention, deletion, export and privacy obligations.

**Current evidence / limitation:** PostgreSQL integration tests and explicit CI pool settings are development evidence. No production backup/restore drill, RPO/RTO evidence or approved database operations runbook is established here.

## 7. Observability and incident response

- [ ] Emit structured, correlation-ID-aware logs with secrets and message payloads redacted.
- [ ] Measure API latency/errors, auth denials, rate-limit rejections, SSE connections/drops, queue depth/age, retries, terminal failures and database pool waits.
- [ ] Add traces for send → outbox → worker → recipient inbox → acknowledgement.
- [ ] Create dashboards and actionable alerts with documented owners and thresholds.
- [ ] Define incident severity, on-call ownership, escalation, communication and post-incident review.
- [ ] Verify monitoring during partial database/service failure.

**Current evidence / limitation:** CI artifacts and benchmark JSON provide test evidence; they are not production monitoring, alerting or an on-call process.

## 8. Deployment, configuration and secrets

- [ ] Use TLS for external and service-to-service traffic; define certificate rotation.
- [ ] Store secrets in an approved secret manager; prohibit secrets in source, images, logs and CI artifacts.
- [ ] Rotate RATE_LIMIT_HASH_SECRET safely and consistently across service instances.
- [ ] Pin and scan runtime images; run as non-root with minimal filesystem/network permissions.
- [ ] Define environment separation, configuration validation and safe startup failure for missing/weak secrets.
- [ ] Test graceful shutdown, rolling deploy, schema compatibility and rollback.
- [ ] Establish release artifact provenance, immutable versioning and deployment audit.

## 9. Security, dependencies and legal review

- [ ] Complete a threat model covering account takeover, session theft, IDOR, tenant leakage, replay, abuse, DoS, insider access and supply-chain compromise.
- [ ] Run dependency, container, secret and static-analysis scans on the exact release commit.
- [ ] Triage critical/high vulnerabilities and record accepted residual risks with owner and expiry.
- [ ] Review all license-policy findings and record legal/product decisions.
- [ ] Keep license/security gates fail-closed; do not suppress a finding merely to obtain a green CI badge.
- [ ] Record an independent security review and closure of findings.

**Known Kotlin blocker:** jakarta.annotation-api 2.1.1 remains REVIEW_REQUIRED in the conservative license gate. It is transitively required by the current embedded-Tomcat runtime graph; removing it without a compatible replacement broke startup. Keep it until an explicit legal/product decision or tested replacement is recorded. See DEPENDENCY_LICENSE_REVIEW.md.

## 10. Performance, resilience and release validation

- [ ] Run fixed offered-load tests with the same request rate, concurrency, dataset and runner class for every candidate.
- [ ] Record p50/p95/p99 latency, error rate, queue age, backlog, worker throughput, pool wait, CPU and memory.
- [ ] Run sustained soak and burst tests at expected peak plus agreed safety margin.
- [ ] Run slow-client SSE tests, reconnect storms, worker/database failover and restore drills.
- [ ] Define numeric SLOs and capacity headroom before claiming production readiness.
- [ ] Repeat all tests on the exact release commit and archive immutable artifacts.

**Current evidence / limitation:** existing fixed-queue drain and concurrency/soak numbers are engineering comparisons, not production capacity or SLO evidence. Hosted-runner differences and saturation-driven offered load limit direct ranking. See POLYGLOT_MESSAGE_POC_COMPARISON.md.

## Release decision procedure

A release candidate remains **NO-GO** while any mandatory gate is open, any critical/high security issue is unresolved, the Kotlin license review is unresolved for a Kotlin release candidate, or required owner/product/legal approvals are absent.

Before changing this document to **GO**:

1. Attach evidence for every completed gate: exact commit, CI run, test report, configuration or signed approval.
2. Record unresolved risks with severity, mitigation, owner and due date. Risk acceptance must come from the authorized owner, not be inferred from a passing test.
3. Verify that the exact release artifact—not merely a nearby branch revision—passed the complete release pipeline.
4. Obtain explicit owner approval for deployment/release. A merge or green CI run alone is not release authorization.

## Related documents

- Polyglot message PoC comparison and release boundary: POLYGLOT_MESSAGE_POC_COMPARISON.md
- Shared message contract v1: ../../poc/shared/MESSAGE_CONTRACT_V1.md
- Kotlin dependency license review: DEPENDENCY_LICENSE_REVIEW.md
- API rate limiting: API_RATE_LIMITING.md
- Hard crash/recovery test plan: ../testing/HARD_CRASH_RECOVERY_TEST_PLAN_2026-11-27.md
- Engineering validation log: ../testing/ENGINEERING_VALIDATION_LOG.md
