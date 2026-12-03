import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import pg from "pg";
const { Pool } = pg;
import { SseConnectionStore } from "../src/sse-store.js";

const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
before(async () => {
  const schema = await readFile(new URL("../schema.sql", import.meta.url), "utf8");
  for (const statement of schema.split(";").map(s => s.trim()).filter(Boolean)) {
    await pool.query(statement);
  }
});
after(async () => pool.end());

test("shared SSE admission is atomic across independent store instances", async () => {
  const account = "sse-account-" + randomUUID();
  const limits = { maxGlobal: 20, maxPerAccount: 3, maxPerPeer: 20 };
  const stores = Array.from({ length: 12 }, () => new SseConnectionStore(pool, limits));
  const results = await Promise.all(stores.map((store, i) => store.acquire(account, "peer-" + i)));
  const admitted = results.filter(x => x.leaseId !== null);
  assert.equal(admitted.length, 3);
  assert.equal(results.filter(x => x.rejectedBy === "account").length, 9);
  await Promise.all(admitted.map(x => stores[0]!.release(x.leaseId!)));
});

test("shared SSE admission enforces the peer and global caps", async () => {
  const limits = { maxGlobal: 3, maxPerAccount: 10, maxPerPeer: 2 };
  const store = new SseConnectionStore(pool, limits);
  const peer = "shared-peer-" + randomUUID();
  const samePeer = await Promise.all(
    Array.from({ length: 5 }, (_, i) => store.acquire("account-" + i + "-" + randomUUID(), peer))
  );
  assert.equal(samePeer.filter(x => x.leaseId !== null).length, 2);
  assert.equal(samePeer.filter(x => x.rejectedBy === "ip").length, 3);

  const other = await Promise.all([
    store.acquire("global-a-" + randomUUID(), "global-peer-a-" + randomUUID()),
    store.acquire("global-b-" + randomUUID(), "global-peer-b-" + randomUUID()),
    store.acquire("global-c-" + randomUUID(), "global-peer-c-" + randomUUID())
  ]);
  assert.equal(other.filter(x => x.leaseId !== null).length, 1);
  assert.equal(other.filter(x => x.rejectedBy === "global").length, 2);

  const ids = [...samePeer, ...other].flatMap(x => x.leaseId ? [x.leaseId] : []);
  await Promise.all(ids.map(id => store.release(id)));
});

test("shared SSE leases renew, expire and release safely", async () => {
  const store = new SseConnectionStore(pool, {
    maxGlobal: 5, maxPerAccount: 2, maxPerPeer: 2
  }, 30);
  const account = "lease-account-" + randomUUID();
  const peer = "lease-peer-" + randomUUID();
  const first = await store.acquire(account, peer);
  assert.ok(first.leaseId);
  assert.equal(await store.renew(first.leaseId), true);
  await pool.query(
    "UPDATE sse_connection_leases SET expires_at=statement_timestamp()-interval '1 second' WHERE lease_id=$1",
    [first.leaseId]
  );
  assert.equal(await store.renew(first.leaseId), false);
  const replacement = await store.acquire(account, peer);
  assert.ok(replacement.leaseId);
  await store.release(replacement.leaseId);
  await store.release(first.leaseId);
});

test("SSE lease table stores HMAC digests rather than account or peer identifiers", async () => {
  const store = new SseConnectionStore(pool, {
    maxGlobal: 5, maxPerAccount: 2, maxPerPeer: 2
  });
  const account = "private-account-" + randomUUID();
  const peer = "private-peer-" + randomUUID();
  const admission = await store.acquire(account, peer);
  assert.ok(admission.leaseId);
  const row = await pool.query<{ account_key: string; peer_key: string }>(
    "SELECT account_key,peer_key FROM sse_connection_leases WHERE lease_id=$1",
    [admission.leaseId]
  );
  assert.equal(row.rowCount, 1);
  assert.notEqual(row.rows[0]!.account_key, account);
  assert.notEqual(row.rows[0]!.peer_key, peer);
  assert.equal(row.rows[0]!.account_key.length, 64);
  assert.equal(row.rows[0]!.peer_key.length, 64);
  await store.release(admission.leaseId);
});
