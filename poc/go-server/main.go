package main

import (
	"context"
	"embed"
	"errors"
	"log"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"syscall"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

//go:embed schema.sql
var schemaFS embed.FS

func main() {
	dsn := os.Getenv("DATABASE_URL")
	if dsn == "" {
		log.Fatal("DATABASE_URL is required")
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	poolMax, err := envInt("DATABASE_POOL_MAX", 10)
	if err != nil || poolMax < 4 || poolMax > 100 {
		log.Fatal("DATABASE_POOL_MAX must be an integer between 4 and 100")
	}
	poolConfig, err := pgxpool.ParseConfig(dsn)
	if err != nil {
		log.Fatalf("parse PostgreSQL pool config: %v", err)
	}
	poolConfig.MaxConns = int32(poolMax)
	pool, err := pgxpool.NewWithConfig(ctx, poolConfig)
	if err != nil {
		log.Fatalf("create PostgreSQL pool: %v", err)
	}
	defer pool.Close()
	if err := pool.Ping(ctx); err != nil {
		log.Fatalf("connect to PostgreSQL: %v", err)
	}
	schema, err := schemaFS.ReadFile("schema.sql")
	if err != nil {
		log.Fatalf("read embedded schema: %v", err)
	}
	if err := applySchema(ctx, pool, string(schema)); err != nil {
		log.Fatalf("apply PoC schema: %v", err)
	}

	workerConcurrency, err := envInt("DELIVERY_WORKER_CONCURRENCY", 4)
	if err != nil {
		log.Fatal("DELIVERY_WORKER_CONCURRENCY must be an integer")
	}
	workerBatchSize, err := envInt("DELIVERY_WORKER_BATCH_SIZE", 40)
	if err != nil {
		log.Fatal("DELIVERY_WORKER_BATCH_SIZE must be an integer")
	}
	workerLeaseMS, err := envInt("DELIVERY_WORKER_LEASE_MS", 30000)
	if err != nil {
		log.Fatal("DELIVERY_WORKER_LEASE_MS must be an integer")
	}
	if workerConcurrency < 1 || workerConcurrency > 32 ||
		workerBatchSize < workerConcurrency || workerBatchSize > 500 ||
		workerLeaseMS < 1000 || workerLeaseMS > 120000 ||
		poolMax < workerConcurrency+2 {
		log.Fatal("invalid delivery worker configuration or insufficient DATABASE_POOL_MAX headroom")
	}

	if err := validateRateLimitConfig(); err != nil {
		log.Fatal(err)
	}

	store := NewStore(pool)
	go RunOutboxWorker(ctx, store, 250*time.Millisecond, workerBatchSize, workerConcurrency, time.Duration(workerLeaseMS)*time.Millisecond)

	server := &http.Server{
		Addr:              envOr("LISTEN_ADDR", ":8080"),
		Handler:           NewAPI(store),
		ReadHeaderTimeout: 5 * time.Second,
	}
	go func() {
		<-ctx.Done()
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if err := server.Shutdown(shutdownCtx); err != nil {
			_ = server.Close()
		}
	}()
	log.Printf("Go durable-message PoC listening on %s", server.Addr)
	if err := server.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		log.Fatalf("HTTP server: %v", err)
	}
}

func envInt(key string, fallback int) (int, error) {
	value := os.Getenv(key)
	if value == "" {
		return fallback, nil
	}
	parsed, err := strconv.Atoi(value)
	if err != nil {
		return 0, err
	}
	return parsed, nil
}

func envOr(key, fallback string) string {
	if value := os.Getenv(key); value != "" {
		return value
	}
	return fallback
}
