package com.jetson.poc

import org.springframework.beans.factory.annotation.Value
import org.springframework.jdbc.core.JdbcTemplate
import org.springframework.stereotype.Component
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec
import kotlin.math.ceil

data class RateLimitResult(val allowed:Boolean, val retryAfterSeconds:Int)

@Component
class RateLimitStore(
    private val jdbc:JdbcTemplate,
    @Value("\${RATE_LIMIT_HASH_SECRET:}") configuredSecret:String,
    @Value("\${DATABASE_URL:}") databaseUrl:String,
    @Value("\${NODE_ENV:}") nodeEnv:String,
    @Value("\${JETSON_TEST_RATE_LIMIT_SCALE:1}") testScaleRaw:String
) {
    private val hmacSecret:ByteArray
    private val scale:Double

    init {
        if(nodeEnv.equals("production",ignoreCase=true) && configuredSecret.toByteArray(Charsets.UTF_8).size<32) {
            throw IllegalStateException("RATE_LIMIT_HASH_SECRET must be set to at least 32 bytes in production")
        }
        val secret=when {
            configuredSecret.isNotEmpty() -> configuredSecret
            databaseUrl.isNotEmpty() -> databaseUrl
            else -> "jetson-rate-limit-development-only"
        }
        hmacSecret=secret.toByteArray(Charsets.UTF_8)
        scale=if(nodeEnv.equals("test",ignoreCase=true)) {
            val parsed=testScaleRaw.toDoubleOrNull() ?: throw IllegalStateException("invalid JETSON_TEST_RATE_LIMIT_SCALE")
            require(parsed in 1.0..10000.0) { "JETSON_TEST_RATE_LIMIT_SCALE must be between 1 and 10000" }
            parsed
        } else 1.0
    }

    fun consume(key:String,capacity:Double,refillPerSecond:Double):RateLimitResult {
        require(key.isNotBlank() && key.length<=512)
        require(capacity.isFinite() && capacity>=1.0)
        require(refillPerSecond.isFinite() && refillPerSecond>0.0)
        val mac=Mac.getInstance("HmacSHA256")
        mac.init(SecretKeySpec(hmacSecret,"HmacSHA256"))
        val bucketKey=mac.doFinal(key.toByteArray(Charsets.UTF_8))
            .joinToString("") { "%02x".format(it.toInt() and 0xff) }
        val row=jdbc.queryForMap(
            """
            INSERT INTO api_rate_limit_buckets(bucket_key,tokens,capacity,refill_per_second,refilled_at,updated_at,last_allowed)
            VALUES(?, ? - 1, ?, ?, statement_timestamp(), statement_timestamp(), TRUE)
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
                refilled_at=statement_timestamp(),
                updated_at=statement_timestamp()
            RETURNING last_allowed AS allowed,tokens::double precision AS tokens,refill_per_second::double precision AS refill_per_second
            """.trimIndent(),
            bucketKey,capacity*scale,capacity*scale,refillPerSecond*scale
        )
        val allowed=row["allowed"] as Boolean
        if(allowed) return RateLimitResult(true,0)
        val tokens=(row["tokens"] as Number).toDouble()
        val refill=(row["refill_per_second"] as Number).toDouble()
        return RateLimitResult(false,ceil((1.0-tokens)/refill).toInt().coerceAtLeast(1))
    }
}
