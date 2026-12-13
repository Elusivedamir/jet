# Go durable-message core PoC

**Status:** isolated research prototype; not production code and not a production-stack selection.

## What this slice implements

- PostgreSQL schema for direct conversations, membership, ordered messages and durable per-recipient outbox intents.
- Committed `go.sum`; CI verifies it with `go mod tidy -diff` and `go mod verify` without changing the dependency graph.
- Sender-scoped idempotency key serialized with a PostgreSQL transaction advisory lock.
- Atomic transaction for message identity, conversation position and delivery intent.
- HTTP acceptance response only after commit.
- Conversation-membership checks on send and history access.
- Cursor-based history endpoint.
- Validates Node-issued bearer sessions against the shared `accounts` / `sessions` tables using the SHA-256 token digest contract.
- Shared PostgreSQL HMAC token buckets for transport-peer IP, authenticated account and message-write budgets; bucket keys use the same HMAC-SHA256 contract as Node.
- Test-only identity header (`X-Test-Account`) to isolate the persistence contract. It is accepted only when `JETSON_ALLOW_TEST_IDENTITY=true` and `NODE_ENV` is not `production`; `/healthz` remains public.

## What it deliberately does not implement

- Credential registration/login and session issuance, rotation or logout endpoints (these remain owned by the Node auth service); production authorization policy beyond conversation membership or device-level push.
- Production migrations, schema versioning, encryption/E2EE, advanced route-specific abuse budgets, observability or deployment. Production requires `RATE_LIMIT_HASH_SECRET` of at least 32 bytes; `JETSON_TEST_RATE_LIMIT_SCALE` is honored only in `NODE_ENV=test`.
- Group conversations; a send is rejected unless there is exactly one recipient besides the sender.

Do not expose this service to the public internet. The Go PoC validates shared Node-issued bearer sessions but does not issue credentials or provide the complete session lifecycle. The test identity shim is disabled by default and rejects all `/v1/` requests in production mode. CI exercises bearer-token validation and verifies that a spoofed `X-Test-Account` receives HTTP 401 when the shim is disabled.

## SSE connection controls (Go PoC)

The Go HTTP prototype now applies a process-local admission guard before opening each conversation event stream:

- `SSE_MAX_CONNECTIONS`: 1000 concurrent streams per process (default).
- `SSE_MAX_CONNECTIONS_PER_ACCOUNT`: 5 streams per account per process (default).
- `SSE_MAX_CONNECTIONS_PER_IP`: 20 streams per transport-peer IP per process (default).
- `SSE_MAX_LIFETIME_MS`: 900000 ms / 15 minutes per stream (default; accepted range 60 seconds–1 hour).

The handler checks conversation membership before admission, returns HTTP 429 for account/IP caps and HTTP 503 for the per-process global cap, and includes `Retry-After: 5`. It bounds each write with a 10-second response write deadline, polls sequentially every 750 ms with a maximum batch of 50, and releases its counters when the request context or maximum stream lifetime ends. Server shutdown uses a five-second graceful-shutdown window and then force-closes remaining connections.

**Important boundary:** all Go counters are in memory and scoped to one process. They do not enforce a global quota across replicas. The remote peer address depends on deployment proxy topology; trusted-proxy identity handling is not yet configurable. There are unit tests for global/account/IP admission, release idempotency and invalid settings, but slow-reader and multi-process HTTP/SSE integration tests remain open. This is a partial resource guard, not production certification.

## Run locally

Requires Go 1.26.11+ and PostgreSQL 17 (or compatible PostgreSQL). The current candidate pins `pgx/v5` 5.9.2 and `golang.org/x/text` 0.41.0 to address advisories found by the first govulncheck pass.

```sh
export DATABASE_URL='postgres://jetson:jetson_test_only@localhost:5432/jetson_poc?sslmode=disable'
export NODE_ENV=test JETSON_ALLOW_TEST_IDENTITY=true
go mod tidy
go test ./...
go run .
```

The service applies the PoC schema at startup. This is intentionally a disposable prototype convenience, not a production migration strategy.

Send:

```sh
curl -i -X POST http://localhost:8080/v1/conversations/room-a/messages \
  -H 'X-Test-Account: alice' -H 'Content-Type: application/json' \
  -d '{"operation_key":"op-001","payload":"hello"}'
```

History:

```sh
curl -H 'X-Test-Account: bob' \
  'http://localhost:8080/v1/conversations/room-a/messages?after=0&limit=50'
```

Test fixtures must create the conversation and membership rows first. The integration suite does this automatically.

## Reliability boundaries

An HTTP 202 is emitted only after the transaction commits message + sequence + outbox rows. If the connection drops after commit but before the response, retrying the same sender/key/payload/conversation returns the original message. Reusing the same sender/key with another payload or conversation conflicts. Different senders have independent key scopes.

The worker consumes the durable outbox into a PostgreSQL recipient inbox. This proves durable server-side inbox creation and resumable SSE retrieval, **not device display or push notification delivery**.


## Recipient delivery extension

The worker polls every 250 ms, claims up to 40 pending/expired items with SKIP LOCKED, assigns a 30-second lease and fencing token, and dispatches up to four items concurrently by default. Runtime settings are configurable with `DATABASE_POOL_MAX` (default 10), `DELIVERY_WORKER_CONCURRENCY` (default 4), `DELIVERY_WORKER_BATCH_SIZE` (default 40) and `DELIVERY_WORKER_LEASE_MS` (default 30000); CI benchmark profile overrides these to 30 / 12 / 120 / 30000 to match Node and Kotlin. Batch size is capped at 500, concurrency at 32, and pool headroom is validated. It writes a durable recipient_inbox row in the same transaction that marks the outbox item completed. A worker can write only while its fencing token is current and its lease has not expired; an expired or replaced lease cannot complete or reschedule the item. Failures are rescheduled with bounded exponential delay; after eight attempts the item enters terminal_failure.

- GET /v1/conversations/{id}/events?after=0 — polling-backed SSE stream, resumable by cursor (Last-Event-ID is also accepted).
- POST /v1/messages/{id}/ack — idempotent recipient acknowledgement.

SSE delivery is at-least-once from a durable cursor and clients must de-duplicate by message_id/position. Outbox completion confirms durable inbox creation, not device display. The worker currently uses the recipient inbox as the dispatch destination; no external broker or mobile push is involved.
