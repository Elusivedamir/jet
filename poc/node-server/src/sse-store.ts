import { randomUUID } from "node:crypto";
import type { Pool as PoolType } from "pg";
import { rateLimitDigest } from "./rate-limit.js";

export type SseAdmissionScope = "global" | "account" | "ip";
export type SseAdmissionResult =
  | { leaseId: string; rejectedBy: null }
  | { leaseId: null; rejectedBy: SseAdmissionScope };

export interface SseConnectionLimits {
  maxGlobal: number;
  maxPerAccount: number;
  maxPerPeer: number;
}

export class SseConnectionStore {
  constructor(
    private readonly pool: PoolType,
    private readonly limits: SseConnectionLimits,
    private readonly leaseSeconds = 30
  ) {
    for (const [name, value] of Object.entries(limits)) {
      if (!Number.isSafeInteger(value) || value < 1 || value > 100_000) {
        throw new Error(`${name} must be an integer between 1 and 100000`);
      }
    }
    if (!Number.isSafeInteger(leaseSeconds) || leaseSeconds < 10 || leaseSeconds > 300) {
      throw new Error("leaseSeconds must be an integer between 10 and 300");
    }
  }

  async acquire(account: string, peer: string): Promise<SseAdmissionResult> {
    if (!account || !peer) throw new TypeError("SSE account and peer keys are required");
    const accountKey = rateLimitDigest("sse-account:" + account);
    const peerKey = rateLimitDigest("sse-peer:" + peer);
    const client = await this.pool.connect();
    let transactionOpen = false;
    try {
      await client.query("BEGIN");
      transactionOpen = true;
      // Serialize admission decisions across Node replicas sharing this database.
      await client.query("SELECT pg_advisory_xact_lock(1246053459, 1)");
      await client.query(
        "DELETE FROM sse_connection_leases WHERE expires_at <= statement_timestamp()"
      );
      const counts = await client.query<{
        global_count: number;
        account_count: number;
        peer_count: number;
      }>(`
        SELECT
          count(*)::int AS global_count,
          count(*) FILTER (WHERE account_key=$1)::int AS account_count,
          count(*) FILTER (WHERE peer_key=$2)::int AS peer_count
        FROM sse_connection_leases
        WHERE expires_at > statement_timestamp()
      `, [accountKey, peerKey]);
      const row = counts.rows[0]!;
      if (row.global_count >= this.limits.maxGlobal) {
        await client.query("ROLLBACK");
        transactionOpen = false;
        return { leaseId: null, rejectedBy: "global" };
      }
      if (row.account_count >= this.limits.maxPerAccount) {
        await client.query("ROLLBACK");
        transactionOpen = false;
        return { leaseId: null, rejectedBy: "account" };
      }
      if (row.peer_count >= this.limits.maxPerPeer) {
        await client.query("ROLLBACK");
        transactionOpen = false;
        return { leaseId: null, rejectedBy: "ip" };
      }

      const leaseId = randomUUID();
      await client.query(`
        INSERT INTO sse_connection_leases(lease_id,account_key,peer_key,expires_at)
        VALUES($1,$2,$3,statement_timestamp()+($4::integer * interval '1 second'))
      `, [leaseId, accountKey, peerKey, this.leaseSeconds]);
      await client.query("COMMIT");
      transactionOpen = false;
      return { leaseId, rejectedBy: null };
    } catch (error) {
      if (transactionOpen) await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async renew(leaseId: string): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE sse_connection_leases
       SET expires_at=statement_timestamp()+($2::integer * interval '1 second')
       WHERE lease_id=$1 AND expires_at > statement_timestamp()
       RETURNING lease_id`,
      [leaseId, this.leaseSeconds]
    );
    return result.rowCount === 1;
  }

  async release(leaseId: string): Promise<void> {
    await this.pool.query("DELETE FROM sse_connection_leases WHERE lease_id=$1", [leaseId]);
  }
}
