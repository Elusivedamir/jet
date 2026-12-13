package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"
)

type API struct {
	store          *Store
	sse            *sseLimiter
	sseMaxLifetime time.Duration
}

func writeAPIError(w http.ResponseWriter, status int, message string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]string{"error": message})
}

func NewAPI(store *Store) http.Handler {
	limiter, lifetime, err := newSSELimiterFromEnv()
	if err != nil {
		panic(err)
	}
	api := &API{store: store, sse: limiter, sseMaxLifetime: lifetime}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusNoContent)
	})
	mux.HandleFunc("POST /v1/conversations/{conversationID}/messages", api.send)
	mux.HandleFunc("GET /v1/conversations/{conversationID}/messages", api.history)
	mux.HandleFunc("GET /v1/conversations/{conversationID}/events", api.events)
	mux.HandleFunc("POST /v1/messages/{messageID}/ack", api.acknowledge)
	return testIdentityOnly(mux, store)
}

func enforceRateLimit(w http.ResponseWriter, r *http.Request, store *Store, key string, capacity, refillPerSecond float64) bool {
	allowed, retryAfter, err := store.ConsumeRateLimit(r.Context(), key, capacity, refillPerSecond)
	if err != nil {
		writeAPIError(w, http.StatusServiceUnavailable, "temporarily unavailable")
		return false
	}
	if allowed {
		return true
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Retry-After", strconv.Itoa(retryAfter))
	w.WriteHeader(http.StatusTooManyRequests)
	_ = json.NewEncoder(w).Encode(map[string]any{
		"error":               "rate limit exceeded",
		"retry_after_seconds": retryAfter,
	})
	return false
}

func peerAddress(remoteAddr string) string {
	if host, _, err := net.SplitHostPort(remoteAddr); err == nil && host != "" {
		return host
	}
	if remoteAddr == "" {
		return "unknown"
	}
	return remoteAddr
}

// testIdentityOnly is a local-development fallback only. Production requests must
// carry a valid Node-issued bearer session; caller-controlled account headers are never trusted.
func testIdentityOnly(next http.Handler, store *Store) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/healthz" && r.Method == http.MethodGet {
			next.ServeHTTP(w, r)
			return
		}
		if strings.HasPrefix(r.URL.Path, "/v1/") &&
			!enforceRateLimit(w, r, store, "ip:api:"+peerAddress(r.RemoteAddr), 300, 10) {
			return
		}
		if authorization := r.Header.Get("Authorization"); authorization != "" {
			token, ok := strings.CutPrefix(authorization, "Bearer ")
			if !ok || !validSessionToken(token) {
				writeAPIError(w, http.StatusUnauthorized, "invalid bearer session")
				return
			}
			account, err := store.AuthenticateToken(r.Context(), token)
			if err != nil {
				writeAPIError(w, http.StatusInternalServerError, "authentication lookup failed")
				return
			}
			if account == "" {
				writeAPIError(w, http.StatusUnauthorized, "invalid bearer session")
				return
			}
			ctx := context.WithValue(r.Context(), accountContextKey{}, account)
			if !enforceRateLimit(w, r, store, "account:"+account, 120, 2) {
				return
			}
			if r.Method == http.MethodPost {
				parts := strings.Split(strings.Trim(r.URL.Path, "/"), "/")
				if len(parts) == 4 && parts[0] == "v1" && parts[1] == "conversations" && parts[3] == "messages" &&
					!enforceRateLimit(w, r, store, "account:message-write:"+account, 30, 1) {
					return
				}
			}
			next.ServeHTTP(w, r.WithContext(ctx))
			return
		}
		if strings.EqualFold(os.Getenv("NODE_ENV"), "production") ||
			os.Getenv("JETSON_ALLOW_TEST_IDENTITY") != "true" {
			writeAPIError(w, http.StatusUnauthorized, "authentication required")
			return
		}
		account := strings.TrimSpace(r.Header.Get("X-Test-Account"))
		if account == "" {
			writeAPIError(w, http.StatusUnauthorized, "missing test identity")
			return
		}
		ctx := context.WithValue(r.Context(), accountContextKey{}, account)
		if !enforceRateLimit(w, r, store, "account:"+account, 120, 2) {
			return
		}
		if r.Method == http.MethodPost {
			parts := strings.Split(strings.Trim(r.URL.Path, "/"), "/")
			if len(parts) == 4 && parts[0] == "v1" && parts[1] == "conversations" && parts[3] == "messages" &&
				!enforceRateLimit(w, r, store, "account:message-write:"+account, 30, 1) {
				return
			}
		}
		next.ServeHTTP(w, r.WithContext(ctx))
	})
}

func validSessionToken(token string) bool {
	if len(token) < 40 || len(token) > 64 {
		return false
	}
	for _, char := range token {
		if !((char >= 'a' && char <= 'z') || (char >= 'A' && char <= 'Z') ||
			(char >= '0' && char <= '9') || char == '_' || char == '-') {
			return false
		}
	}
	return true
}

func (s *Store) AuthenticateToken(ctx context.Context, token string) (string, error) {
	digest := sha256.Sum256([]byte(token))
	rows, err := s.pool.Query(ctx, `
		SELECT a.id
		FROM sessions s
		JOIN accounts a ON a.id=s.account_id
		WHERE s.token_hash=$1 AND s.revoked_at IS NULL AND s.expires_at>now()
	`, hex.EncodeToString(digest[:]))
	if err != nil {
		return "", err
	}
	defer rows.Close()
	if !rows.Next() {
		return "", rows.Err()
	}
	var account string
	if err := rows.Scan(&account); err != nil {
		return "", err
	}
	return account, rows.Err()
}

type accountContextKey struct{}

func accountFromContext(r *http.Request) string {
	account, _ := r.Context().Value(accountContextKey{}).(string)
	return account
}

func (a *API) send(w http.ResponseWriter, r *http.Request) {
	var body struct {
		OperationKey string `json:"operation_key"`
		Payload      string `json:"payload"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64*1024)).Decode(&body); err != nil {
		writeAPIError(w, http.StatusBadRequest, "invalid JSON body")
		return
	}
	message, err := a.store.Send(r.Context(), accountFromContext(r), r.PathValue("conversationID"), body.OperationKey, body.Payload)
	if err != nil {
		switch {
		case errors.Is(err, ErrInvalidRequest):
			writeAPIError(w, http.StatusBadRequest, "invalid message request")
		case errors.Is(err, ErrNotMember):
			writeAPIError(w, http.StatusForbidden, "not a conversation member")
		case errors.Is(err, ErrConflict):
			writeAPIError(w, http.StatusConflict, "operation key conflict")
		default:
			writeAPIError(w, http.StatusInternalServerError, "message persistence failed")
		}
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusAccepted)
	_ = json.NewEncoder(w).Encode(message)
}

func (a *API) history(w http.ResponseWriter, r *http.Request) {
	after, err := parseCursor(r)
	if err != nil {
		writeAPIError(w, http.StatusBadRequest, "invalid cursor")
		return
	}
	limit := 50
	if raw := r.URL.Query().Get("limit"); raw != "" {
		limit, err = strconv.Atoi(raw)
		if err != nil {
			writeAPIError(w, http.StatusBadRequest, "invalid limit")
			return
		}
	}
	messages, err := a.store.History(r.Context(), accountFromContext(r), r.PathValue("conversationID"), after, limit)
	if err != nil {
		if errors.Is(err, ErrInvalidRequest) {
			writeAPIError(w, http.StatusBadRequest, "invalid history request")
		} else if errors.Is(err, ErrNotMember) {
			writeAPIError(w, http.StatusForbidden, "not a conversation member")
		} else {
			writeAPIError(w, http.StatusInternalServerError, "history unavailable")
		}
		return
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(messages)
}

func parseCursor(r *http.Request) (int64, error) {
	raw := r.Header.Get("Last-Event-ID")
	if raw == "" {
		raw = r.URL.Query().Get("after")
	}
	if raw == "" {
		return 0, nil
	}
	if raw != "0" && (raw[0] == '0' || strings.Trim(raw, "0123456789") != "") {
		return 0, ErrInvalidRequest
	}
	cursor, err := strconv.ParseInt(raw, 10, 64)
	if err != nil || cursor < 0 {
		return 0, ErrInvalidRequest
	}
	return cursor, nil
}

func (a *API) events(w http.ResponseWriter, r *http.Request) {
	if _, err := a.store.InboxAfter(r.Context(), accountFromContext(r), r.PathValue("conversationID"), 0, 1); err != nil {
		if errors.Is(err, ErrNotMember) {
			writeAPIError(w, http.StatusForbidden, "not a conversation member")
		} else {
			writeAPIError(w, http.StatusBadRequest, "event stream unavailable")
		}
		return
	}
	flusher, ok := w.(http.Flusher)
	if !ok {
		writeAPIError(w, http.StatusInternalServerError, "streaming unsupported")
		return
	}
	cursor, err := parseCursor(r)
	if err != nil {
		writeAPIError(w, http.StatusBadRequest, "invalid cursor")
		return
	}
	account := accountFromContext(r)
	release, rejectedBy := a.sse.acquire(account, peerAddress(r.RemoteAddr))
	if release == nil {
		status := http.StatusTooManyRequests
		if rejectedBy == "global" {
			status = http.StatusServiceUnavailable
		}
		w.Header().Set("Retry-After", "5")
		writeAPIError(w, status, "SSE connection limit reached")
		return
	}
	defer release()
	streamCtx, cancel := context.WithTimeout(r.Context(), a.sseMaxLifetime)
	defer cancel()
	controller := http.NewResponseController(w)
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache, no-transform")
	w.Header().Set("X-Accel-Buffering", "no")
	w.WriteHeader(http.StatusOK)
	flusher.Flush()

	ticker := time.NewTicker(750 * time.Millisecond)
	defer ticker.Stop()
	for {
		select {
		case <-streamCtx.Done():
			return
		case <-ticker.C:
			messages, err := a.store.InboxAfter(streamCtx, account, r.PathValue("conversationID"), cursor, 50)
			if err != nil {
				return
			}
			for _, message := range messages {
				_ = controller.SetWriteDeadline(time.Now().Add(10 * time.Second))
				payload, err := json.Marshal(message)
				if err != nil {
					return
				}
				if _, err := fmt.Fprintf(w, "id: %d\nevent: message\ndata: %s\n\n", message.Position, payload); err != nil {
					return
				}
				cursor = message.Position
			}
			if len(messages) == 0 {
				_ = controller.SetWriteDeadline(time.Now().Add(10 * time.Second))
				if _, err := fmt.Fprint(w, ": keepalive\n\n"); err != nil {
					return
				}
			}
			flusher.Flush()
		}
	}
}

func (a *API) acknowledge(w http.ResponseWriter, r *http.Request) {
	if err := a.store.Acknowledge(r.Context(), accountFromContext(r), r.PathValue("messageID")); err != nil {
		if errors.Is(err, ErrNotMember) {
			writeAPIError(w, http.StatusForbidden, "message not available to account")
		} else {
			writeAPIError(w, http.StatusBadRequest, "acknowledgement failed")
		}
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
