import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createHmac, randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import pg from "pg";
const {Pool}=pg;
import {RateLimitStore} from "../src/rate-limit.js";

const pool=new Pool({connectionString:process.env.TEST_DATABASE_URL});
const limits=new RateLimitStore(pool);
before(async()=>{
 const schema=await readFile(new URL("../schema.sql",import.meta.url),"utf8");
 for(const statement of schema.split(";").map(s=>s.trim()).filter(Boolean))await pool.query(statement);
});
after(async()=>pool.end());

test("shared token bucket atomically limits concurrent requests across workers",async()=>{
 const key="concurrent:"+randomBytes(12).toString("hex");
 const results=await Promise.all(Array.from({length:24},()=>new RateLimitStore(pool).consume(key,5,0.000001)));
 assert.equal(results.filter(x=>x.allowed).length,5);
 assert.equal(results.filter(x=>!x.allowed).length,19);
 assert.ok(results.filter(x=>!x.allowed).every(x=>x.retryAfterSeconds>=1));
 const stored=await pool.query<{tokens:string;bucket_key:string}>(
  "SELECT tokens,bucket_key FROM api_rate_limit_buckets WHERE bucket_key=$1",
  [createHmac("sha256",process.env.RATE_LIMIT_HASH_SECRET??process.env.DATABASE_URL??"jetson-rate-limit-development-only").update(key,"utf8").digest("hex")]
 );
 assert.equal(stored.rowCount,1);
 assert.ok(Number(stored.rows[0]!.tokens)>=0);
 assert.ok(Number(stored.rows[0]!.tokens)<0.001);
});

test("shared token bucket refills and retains fractional credit after a denied request",async()=>{
 const key="refill:"+randomBytes(12).toString("hex");
 const first=await limits.consume(key,1,1);
 assert.equal(first.allowed,true);
 const denied=await limits.consume(key,1,1);
 assert.equal(denied.allowed,false);
 assert.ok(denied.retryAfterSeconds>=1);
 await pool.query(
  "UPDATE api_rate_limit_buckets SET tokens=0.5,refilled_at=clock_timestamp()-interval '500 milliseconds' WHERE bucket_key=$1",
  [createHmac("sha256",process.env.RATE_LIMIT_HASH_SECRET??process.env.DATABASE_URL??"jetson-rate-limit-development-only").update(key,"utf8").digest("hex")]
 );
 const fractional=await limits.consume(key,1,1);
 assert.equal(fractional.allowed,true);
 assert.ok(fractional.remainingTokens<1);
});

test("denied requests cannot count the same elapsed refill interval twice",async()=>{
 const key="no-double-refill:"+randomBytes(12).toString("hex");
 await limits.consume(key,1,1);
 const hash=createHmac("sha256",process.env.RATE_LIMIT_HASH_SECRET??process.env.DATABASE_URL??"jetson-rate-limit-development-only").update(key,"utf8").digest("hex");
 await pool.query(
  "UPDATE api_rate_limit_buckets SET tokens=0,refilled_at=clock_timestamp()-interval '500 milliseconds' WHERE bucket_key=$1",
  [hash]
 );
 const firstDenied=await limits.consume(key,1,1);
 assert.equal(firstDenied.allowed,false);
 assert.ok(firstDenied.remainingTokens>=0.4 && firstDenied.remainingTokens<0.7);
 const secondDenied=await limits.consume(key,1,1);
 assert.equal(secondDenied.allowed,false);
 assert.ok(secondDenied.remainingTokens<0.7);
});

test("rate limit keys are stored as keyed HMAC-SHA-256 digests, not raw account or IP identifiers",async()=>{
 const key="private-identity:"+randomBytes(12).toString("hex");
 await limits.consume(key,3,1);
 const result=await pool.query<{bucket_key:string}>(
  "SELECT bucket_key FROM api_rate_limit_buckets WHERE bucket_key=$1",
  [createHmac("sha256",process.env.RATE_LIMIT_HASH_SECRET??process.env.DATABASE_URL??"jetson-rate-limit-development-only").update(key,"utf8").digest("hex")]
 );
 assert.equal(result.rowCount,1);
 assert.notEqual(result.rows[0]!.bucket_key,key);
});

test("production startup requires a shared HMAC secret of at least 32 bytes",()=>{
 const moduleUrl=new URL("../src/rate-limit.js",import.meta.url).href;
 const run=(secret:string)=>spawnSync(process.execPath,["--input-type=module","-e","import("+JSON.stringify(moduleUrl)+")"],{
  encoding:"utf8",
  env:{...process.env,NODE_ENV:"production",DATABASE_URL:"",RATE_LIMIT_HASH_SECRET:secret}
 });
 const missing=run("");
 assert.notEqual(missing.status,0);
 assert.match(missing.stderr,/RATE_LIMIT_HASH_SECRET/);
 const short=run("x".repeat(31));
 assert.notEqual(short.status,0);
 assert.match(short.stderr,/at least 32 bytes/);
 const valid=run("x".repeat(32));
 assert.equal(valid.status,0,valid.stderr);
});
