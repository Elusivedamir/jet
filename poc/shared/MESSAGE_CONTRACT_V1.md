# Shared message contract v1

This document defines the deliberately small interoperability surface exercised by the Node, Go, and Kotlin persistence PoCs. It is not a production API specification and does not imply feature parity across the three servers.

Machine-readable message shape: [message-contract.v1.schema.json](./message-contract.v1.schema.json).

## Endpoints covered

| Operation | Request | Successful response |
|---|---|---|
| Send | `POST /v1/conversations/{conversationID}/messages` with JSON `operation_key` and `payload` | `202` and a message object |
| History | `GET /v1/conversations/{conversationID}/messages?after={position}` | `200` and an array of message objects |
| Live delivery | `GET /v1/conversations/{conversationID}/events?after={position}` with `Accept: text/event-stream` | SSE `message` events |
| Acknowledge | `POST /v1/messages/{messageID}/ack` | `204`; repeating the acknowledgement is idempotent |

A v1 message contains these required fields:

- `message_id`: non-empty string identifier.
- `conversation_id`: non-empty string.
- `sender_id`: non-empty string account identifier.
- `operation_key`: non-empty sender-scoped idempotency key.
- `payload`: non-empty opaque string. The PoC does not define encryption or a structured payload format.
- `position`: positive conversation-local sequence encoded as a decimal string (for example, `"9007199254740993"`). This avoids precision loss in JavaScript clients.

Implementations may include additional fields. Clients must ignore unknown fields to allow additive evolution.

## Idempotency and ordering

A retry using the same sender and `operation_key`, with the same conversation and payload, returns the original logical message. Reusing that key with different content or a different conversation conflicts (HTTP 409). The send operation persists the message and delivery intent transactionally.

Positions are monotonically allocated per conversation and are used as history/SSE cursors. All three PoCs emit `position` as a decimal string. This is intentional: PostgreSQL BIGINT values can exceed JavaScript's exact integer range. Cursor input is canonical decimal text: exactly `0` or a positive decimal integer without leading zeroes, signs, whitespace, or non-decimal characters, bounded by the signed PostgreSQL BIGINT maximum. Node preserves decimal cursors as strings; Go and Kotlin parse only after validating this canonical representation. Clients must treat positions as opaque decimal cursors and must not coerce them to floating-point numbers.

## Server-sent events

Each delivered event uses:

```text
id: <position>
event: message
data: <JSON message object>

```

The `data` object follows the message schema. `Last-Event-ID`, when supplied, takes precedence over the `after` query parameter. The selected value is validated; an invalid header must produce HTTP 400 and must not silently fall back to a valid query parameter. The shared harness checks this explicitly with `Last-Event-ID: 01` and `after=0`. Reconnect from the last consumed position; clients should deduplicate by `message_id` as an additional safeguard.

## Error and authentication boundaries

The shared harness asserts the common success statuses and core message fields, plus the 400/403/409 behavior relevant to cursor validation, membership, and idempotency. Error responses use a JSON object with a string `error` field across the exercised Go, Kotlin, and Node endpoints. The exact message text and the full set of error codes are not yet standardized; clients should branch on HTTP status and treat the message as diagnostic text, not a stable machine code.

The shared harness uses `X-Test-Account` as a test identity shim. This is not authentication. Go and Kotlin expose that shim in their PoCs; Node additionally has bearer-token authentication and disables the test identity in production. These differences are security boundaries, not optional deployment settings. None of these PoCs should be exposed as a public production service on the strength of this contract.

## Explicit non-goals

This v1 subset does not standardize: pagination limits, group fan-out behavior, message edits/deletes/reactions, channels, CRM, campaigns, billing/entitlements, moderation, E2EE, rate-limit response bodies, SSE connection limits, or production authentication/authorization. Go and Kotlin currently require exactly one recipient in the tested send path; Node supports broader conversation membership. The common harness provisions a one-recipient conversation and does not establish parity beyond that case.

## Conformance

`poc/shared/contract_harness.py` validates the core v1 message fields for the send response, idempotent retry, and SSE events, and exercises shared idempotency, membership, cursor, acknowledgement, and reconnect behavior. It is a black-box PoC conformance test, not a complete JSON Schema validator or a production readiness certification.
