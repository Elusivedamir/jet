package main

import "testing"

func TestSSELimiterEnforcesGlobalAccountAndPeerCaps(t *testing.T) {
	limiter, err := newSSELimiter(4, 2, 2)
	if err != nil {
		t.Fatal(err)
	}
	releaseA1, scope := limiter.acquire("alice", "peer-a")
	if scope != "" {
		t.Fatalf("first lease rejected: %s", scope)
	}
	releaseA2, scope := limiter.acquire("alice", "peer-b")
	if scope != "" {
		t.Fatalf("second lease rejected: %s", scope)
	}
	if release, scope := limiter.acquire("alice", "peer-c"); release != nil || scope != "account" {
		t.Fatalf("expected account cap, got release=%v scope=%q", release != nil, scope)
	}
	releaseB1, scope := limiter.acquire("bob", "peer-a")
	if scope != "" {
		t.Fatalf("third lease rejected: %s", scope)
	}
	if release, scope := limiter.acquire("carol", "peer-a"); release != nil || scope != "ip" {
		t.Fatalf("expected peer cap, got release=%v scope=%q", release != nil, scope)
	}
	releaseB2, scope := limiter.acquire("bob", "peer-c")
	if scope != "" {
		t.Fatalf("fourth lease rejected: %s", scope)
	}
	if release, scope := limiter.acquire("dave", "peer-d"); release != nil || scope != "global" {
		t.Fatalf("expected global cap, got release=%v scope=%q", release != nil, scope)
	}
	releaseA1()
	releaseC, scope := limiter.acquire("carol", "peer-a")
	if scope != "" {
		t.Fatalf("released peer slot was not reused: %s", scope)
	}
	releaseA2()
	releaseB1()
	releaseB2()
	releaseC()
	if got := limiter.activeConnections(); got != 0 {
		t.Fatalf("active connections = %d, want 0", got)
	}
}

func TestSSELimiterReleaseIsIdempotent(t *testing.T) {
	limiter, _ := newSSELimiter(1, 1, 1)
	release, scope := limiter.acquire("alice", "peer-a")
	if scope != "" {
		t.Fatal(scope)
	}
	release()
	release()
	if got := limiter.activeConnections(); got != 0 {
		t.Fatalf("active connections = %d, want 0", got)
	}
}

func TestSSELimiterRejectsInvalidLimits(t *testing.T) {
	if _, err := newSSELimiter(0, 1, 1); err == nil {
		t.Fatal("expected invalid global cap")
	}
	if _, err := newSSELimiter(1, 100001, 1); err == nil {
		t.Fatal("expected invalid account cap")
	}
}
