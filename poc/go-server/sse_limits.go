package main

import (
	"fmt"
	"sync"
	"time"
)

type sseLimiter struct {
	mu            sync.Mutex
	maxGlobal     int
	maxPerAccount int
	maxPerPeer    int
	active        int
	accounts      map[string]int
	peers         map[string]int
}

func newSSELimiter(maxGlobal, maxPerAccount, maxPerPeer int) (*sseLimiter, error) {
	for name, value := range map[string]int{
		"maxGlobal":     maxGlobal,
		"maxPerAccount": maxPerAccount,
		"maxPerPeer":    maxPerPeer,
	} {
		if value < 1 || value > 100000 {
			return nil, fmt.Errorf("%s must be between 1 and 100000", name)
		}
	}
	return &sseLimiter{
		maxGlobal:     maxGlobal,
		maxPerAccount: maxPerAccount,
		maxPerPeer:    maxPerPeer,
		accounts:      make(map[string]int),
		peers:         make(map[string]int),
	}, nil
}

func newSSELimiterFromEnv() (*sseLimiter, time.Duration, error) {
	global, err := envInt("SSE_MAX_CONNECTIONS", 1000)
	if err != nil {
		return nil, 0, fmt.Errorf("SSE_MAX_CONNECTIONS must be an integer: %w", err)
	}
	account, err := envInt("SSE_MAX_CONNECTIONS_PER_ACCOUNT", 5)
	if err != nil {
		return nil, 0, fmt.Errorf("SSE_MAX_CONNECTIONS_PER_ACCOUNT must be an integer: %w", err)
	}
	peer, err := envInt("SSE_MAX_CONNECTIONS_PER_IP", 20)
	if err != nil {
		return nil, 0, fmt.Errorf("SSE_MAX_CONNECTIONS_PER_IP must be an integer: %w", err)
	}
	lifetime, err := envInt("SSE_MAX_LIFETIME_MS", 900000)
	if err != nil || lifetime < 60000 || lifetime > 3600000 {
		return nil, 0, fmt.Errorf("SSE_MAX_LIFETIME_MS must be between 60000 and 3600000")
	}
	limiter, err := newSSELimiter(global, account, peer)
	if err != nil {
		return nil, 0, err
	}
	return limiter, time.Duration(lifetime) * time.Millisecond, nil
}

func (l *sseLimiter) acquire(account, peer string) (func(), string) {
	l.mu.Lock()
	if l.active >= l.maxGlobal {
		l.mu.Unlock()
		return nil, "global"
	}
	if l.accounts[account] >= l.maxPerAccount {
		l.mu.Unlock()
		return nil, "account"
	}
	if l.peers[peer] >= l.maxPerPeer {
		l.mu.Unlock()
		return nil, "ip"
	}
	l.active++
	l.accounts[account]++
	l.peers[peer]++
	l.mu.Unlock()

	var once sync.Once
	release := func() {
		once.Do(func() {
			l.mu.Lock()
			defer l.mu.Unlock()
			l.active--
			if l.accounts[account] <= 1 {
				delete(l.accounts, account)
			} else {
				l.accounts[account]--
			}
			if l.peers[peer] <= 1 {
				delete(l.peers, peer)
			} else {
				l.peers[peer]--
			}
		})
	}
	return release, ""
}

func (l *sseLimiter) activeConnections() int {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.active
}
