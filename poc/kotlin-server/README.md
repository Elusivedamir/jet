# Kotlin / Spring Boot durable-message PoC

**Status:** isolated research prototype; not production code and not a production-stack selection.

## Contract

- Spring Boot 3.4.4 / Kotlin 2.0.21 / JDK 21 / PostgreSQL.
- TransactionTemplate covers sender-scoped idempotency, conversation sequence, message row and one recipient outbox intent.
- HTTP acceptance follows successful commit.
- Scheduled worker polls every 250 ms, claims up to 40 rows with FOR UPDATE SKIP LOCKED, uses 30-second leases and fencing tokens, and dispatches up to four rows concurrently by default. `DELIVERY_WORKER_BATCH_SIZE`, `DELIVERY_WORKER_CONCURRENCY` and `DELIVERY_WORKER_LEASE_MS` configure the worker; Hikari pool size is configured with `SPRING_DATASOURCE_HIKARI_MAXIMUM_POOL_SIZE`. CI benchmark profile uses batch 120, concurrency 12, lease 30000 ms and Hikari maximum pool 30 (minimum idle 4), matching Node and Go.
- Dispatch atomically creates recipient inbox row and completes the outbox item.
- SSE endpoint resumes from the after cursor; recipient acknowledgement is persisted separately.
- Retry uses bounded exponential delay and terminal failure after eight attempts.
- Shared PostgreSQL HMAC token buckets limit transport-peer IP, authenticated account and message-write budgets. Production requires `RATE_LIMIT_HASH_SECRET` of at least 32 bytes; `JETSON_TEST_RATE_LIMIT_SCALE` is honored only in `NODE_ENV=test`.

## Run

Requires JDK 21+, Maven 3.9+ and PostgreSQL 17+.

    export SPRING_DATASOURCE_URL='jdbc:postgresql://localhost:5432/jetson_poc'
    export SPRING_DATASOURCE_USERNAME='jetson'
    export SPRING_DATASOURCE_PASSWORD='jetson_test_only'
    export NODE_ENV=test JETSON_ALLOW_TEST_IDENTITY=true
    mvn -B test
    mvn spring-boot:run

The schema is initialized from classpath SQL at startup. The API validates Node-issued bearer sessions against the shared `accounts` / `sessions` tables using the SHA-256 token digest contract; it does not issue credentials or implement the full session lifecycle. Tests disable the scheduled worker for deterministic fixtures. The test-only `X-Test-Account` shim is accepted only when `JETSON_ALLOW_TEST_IDENTITY=true` and `NODE_ENV` is not `production`; it is disabled by default, and CI verifies both bearer-session validation and HTTP 401 for a spoofed header when the shim is disabled. Never expose this service publicly.

## Endpoints

- POST /v1/conversations/{id}/messages — JSON operation_key, payload.
- GET /v1/conversations/{id}/messages?after=0 — history.
- GET /v1/conversations/{id}/events?after=0 — SSE stream.
- POST /v1/messages/{id}/ack — recipient acknowledgement.

Exactly one recipient besides the sender is supported. Credential issuance/session lifecycle, migrations, E2EE, advanced route-specific abuse controls, SSE connection admission, or release readiness are not claimed. CI runs Maven in strict checksum mode (`-C`), captures the resolved dependency tree and generates a CycloneDX SBOM. Maven still has no committed full transitive dependency lock; reproducibility review remains open.

## Dependency licensing

The exact PR-head SBOM currently flags `jakarta.annotation-api:2.1.1` for review (EPL-2.0 / GPL-2.0-with-classpath-exception). It is brought in through `spring-boot-starter-web` and is required by the embedded Tomcat runtime; do not exclude it without a compatible replacement and passing startup/crash-recovery tests. The conservative license gate remains intentionally red pending an explicit legal/product decision. See [the dependency license review](../../docs/architecture/DEPENDENCY_LICENSE_REVIEW.md) for the exact-head evidence and decision record.
