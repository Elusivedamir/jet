package main

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"math"
	"os"
	"strconv"
	"strings"
)

func validateRateLimitConfig() error {
	if strings.EqualFold(os.Getenv("NODE_ENV"), "production") &&
		len([]byte(os.Getenv("RATE_LIMIT_HASH_SECRET"))) < 32 {
		return fmt.Errorf("RATE_LIMIT_HASH_SECRET must be set to at least 32 bytes in production")
	}
	if strings.EqualFold(os.Getenv("NODE_ENV"), "test") {
		if raw := os.Getenv("JETSON_TEST_RATE_LIMIT_SCALE"); raw != "" {
			scale, err := strconv.ParseFloat(raw, 64)
			if err != nil || math.IsNaN(scale) || math.IsInf(scale, 0) || scale < 1 || scale > 10000 {
				return fmt.Errorf("JETSON_TEST_RATE_LIMIT_SCALE must be between 1 and 10000")
			}
		}
	}
	return nil
}

func rateLimitSecret() []byte {
	secret := os.Getenv("RATE_LIMIT_HASH_SECRET")
	if secret == "" {
		secret = os.Getenv("DATABASE_URL")
	}
	if secret == "" {
		secret = "jetson-rate-limit-development-only"
	}
	return []byte(secret)
}

func rateLimitScale() float64 {
	if !strings.EqualFold(os.Getenv("NODE_ENV"), "test") {
		return 1
	}
	raw := os.Getenv("JETSON_TEST_RATE_LIMIT_SCALE")
	if raw == "" {
		return 1
	}
	scale, err := strconv.ParseFloat(raw, 64)
	if err != nil || scale < 1 || scale > 10000 {
		return 1
	}
	return scale
}

func (s *Store) ConsumeRateLimit(ctx context.Context, key string, capacity, refillPerSecond float64) (bool, int, error) {
	if key == "" || len(key) > 512 || capacity < 1 || refillPerSecond <= 0 ||
		math.IsNaN(capacity) || math.IsInf(capacity, 0) ||
		math.IsNaN(refillPerSecond) || math.IsInf(refillPerSecond, 0) {
		return false, 0, fmt.Errorf("invalid rate limit bucket configuration")
	}
	capacity *= s.rateLimitScale
	refillPerSecond *= s.rateLimitScale

	mac := hmac.New(sha256.New, s.rateLimitSecret)
	_, _ = mac.Write([]byte(key))
	bucketKey := hex.EncodeToString(mac.Sum(nil))

	var allowed bool
	var tokens, refill float64
	err := s.pool.QueryRow(ctx, `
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
			refilled_at=statement_timestamp(),
			updated_at=statement_timestamp()
		RETURNING last_allowed AS allowed,tokens::double precision AS tokens,refill_per_second::double precision AS refill_per_second
	`, bucketKey, capacity, refillPerSecond).Scan(&allowed, &tokens, &refill)
	if err != nil {
		return false, 0, err
	}
	if allowed {
		return true, 0, nil
	}
	retryAfter := int(math.Ceil((1 - tokens) / refill))
	if retryAfter < 1 {
		retryAfter = 1
	}
	return false, retryAfter, nil
}
