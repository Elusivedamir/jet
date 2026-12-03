import { test } from "node:test";
import assert from "node:assert/strict";
import { SseConnectionRegistry } from "../src/sse-limits.js";

test("SSE registry enforces global, per-account and per-peer limits", () => {
  const registry = new SseConnectionRegistry(4, 2, 2);
  const a1 = registry.tryAcquire("alice", "peer-a");
  const a2 = registry.tryAcquire("alice", "peer-b");
  assert.ok(a1.lease);
  assert.ok(a2.lease);
  assert.equal(registry.tryAcquire("alice", "peer-c").rejectedBy, "account");

  const b1 = registry.tryAcquire("bob", "peer-a");
  assert.ok(b1.lease);
  assert.equal(registry.tryAcquire("carol", "peer-a").rejectedBy, "ip");
  const b2 = registry.tryAcquire("bob", "peer-c");
  assert.ok(b2.lease);
  assert.equal(registry.tryAcquire("dave", "peer-d").rejectedBy, "global");
  assert.equal(registry.activeConnections, 4);

  a1.lease.release();
  const c1 = registry.tryAcquire("carol", "peer-a");
  assert.ok(c1.lease);
  assert.equal(registry.activeConnections, 4);

  a2.lease.release();
  b1.lease.release();
  b2.lease.release();
  c1.lease.release();
  assert.equal(registry.activeConnections, 0);
});

test("SSE connection lease release is idempotent and frees account and peer slots", () => {
  const registry = new SseConnectionRegistry(2, 1, 1);
  const first = registry.tryAcquire("alice", "peer-a");
  assert.ok(first.lease);
  first.lease.release();
  first.lease.release();
  assert.equal(registry.activeConnections, 0);
  const second = registry.tryAcquire("alice", "peer-a");
  assert.ok(second.lease);
  second.lease.release();
});

test("SSE registry rejects invalid limits", () => {
  assert.throws(() => new SseConnectionRegistry(0, 1, 1), /maxGlobal/);
  assert.throws(() => new SseConnectionRegistry(1, 1.5, 1), /maxPerAccount/);
});

test("SSE drain closes active streams and rejects new admissions", () => {
  const registry = new SseConnectionRegistry(3, 2, 2);
  const admission = registry.tryAcquire("alice", "peer-a");
  assert.ok(admission.lease);
  let closed = 0;
  admission.lease.setCloseHandler(() => {
    closed += 1;
    admission.lease.release();
  });

  registry.beginDrain();
  registry.beginDrain();
  assert.equal(closed, 1);
  assert.equal(registry.activeConnections, 0);
  assert.equal(registry.tryAcquire("bob", "peer-b").rejectedBy, "global");
});

test("SSE drain invokes a close handler registered after draining starts", () => {
  const registry = new SseConnectionRegistry(2, 1, 1);
  const admission = registry.tryAcquire("alice", "peer-a");
  assert.ok(admission.lease);
  registry.beginDrain();
  let closed = 0;
  admission.lease.setCloseHandler(() => {
    closed += 1;
    admission.lease.release();
  });
  assert.equal(closed, 1);
  assert.equal(registry.activeConnections, 0);
});
