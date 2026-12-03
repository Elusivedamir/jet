import { createHmac } from "node:crypto";
import type { Pool as PoolType } from "pg";

export type RateLimitResult = {
  allowed: boolean;
  retryAfterSeconds: number;
  remainingTokens: number;
};

const configuredHmacSecret=process.env.RATE_LIMIT_HASH_SECRET;
if(process.env.NODE_ENV==="production" && (!configuredHmacSecret || Buffer.byteLength(configuredHmacSecret,"utf8")<32)) {
  throw new Error("RATE_LIMIT_HASH_SECRET must be set to at least 32 bytes in production");
}
const hmacSecret=configuredHmacSecret??process.env.DATABASE_URL??"jetson-rate-limit-development-only";

export function rateLimitDigest(value:string):string {
  return createHmac("sha256",hmacSecret).update(value,"utf8").digest("hex");
}

export class RateLimitStore {
  private callsSinceCleanup=0;

  constructor(readonly pool:PoolType) {}

  async consume(key:string,capacity:number,refillPerSecond:number):Promise<RateLimitResult> {
    if(!key || key.length>512 || !Number.isFinite(capacity) || capacity<1 ||
       !Number.isFinite(refillPerSecond) || refillPerSecond<=0) {
      throw new TypeError("invalid rate limit bucket configuration");
    }
    const result=await this.pool.query<{allowed:boolean;tokens:string|number;refill_per_second:string|number}>(`
      INSERT INTO api_rate_limit_buckets(bucket_key,tokens,capacity,refill_per_second,refilled_at,updated_at,last_allowed)
      VALUES($1,$2-1,$2,$3,statement_timestamp(),statement_timestamp(),TRUE)
      ON CONFLICT(bucket_key) DO UPDATE SET
        capacity=EXCLUDED.capacity,
        refill_per_second=EXCLUDED.refill_per_second,
        tokens=CASE
          WHEN LEAST(EXCLUDED.capacity,
            api_rate_limit_buckets.tokens+
            GREATEST(0,EXTRACT(EPOCH FROM (statement_timestamp()-api_rate_limit_buckets.refilled_at))) * EXCLUDED.refill_per_second)>=1
          THEN LEAST(EXCLUDED.capacity,
            api_rate_limit_buckets.tokens+
            GREATEST(0,EXTRACT(EPOCH FROM (statement_timestamp()-api_rate_limit_buckets.refilled_at))) * EXCLUDED.refill_per_second)-1
          ELSE LEAST(EXCLUDED.capacity,
            api_rate_limit_buckets.tokens+
            GREATEST(0,EXTRACT(EPOCH FROM (statement_timestamp()-api_rate_limit_buckets.refilled_at))) * EXCLUDED.refill_per_second)
        END,
        last_allowed=LEAST(EXCLUDED.capacity,
          api_rate_limit_buckets.tokens+
          GREATEST(0,EXTRACT(EPOCH FROM (statement_timestamp()-api_rate_limit_buckets.refilled_at))) * EXCLUDED.refill_per_second)>=1,
        -- Persist the fractional balance and advance the clock on both allow and deny.
        refilled_at=statement_timestamp(),
        updated_at=statement_timestamp()
      RETURNING last_allowed AS allowed,tokens,refill_per_second
    `,[rateLimitDigest(key),capacity,refillPerSecond]);
    const row=result.rows[0]!;
    this.callsSinceCleanup++;
    if(this.callsSinceCleanup>=256) {
      this.callsSinceCleanup=0;
      // Cleanup is opportunistic; it never participates in the allow/deny decision.
      void this.pool.query("DELETE FROM api_rate_limit_buckets WHERE updated_at<now()-interval '1 day'").catch(()=>undefined);
    }
    const tokens=Number(row.tokens);
    const refill=Number(row.refill_per_second);
    return {
      allowed:row.allowed,
      retryAfterSeconds:row.allowed?0:Math.max(1,Math.ceil((1-tokens)/refill)),
      remainingTokens:tokens
    };
  }
}
