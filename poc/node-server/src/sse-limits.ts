export type SseLimitScope = "global" | "account" | "ip";

export interface SseConnectionLease {
  release(): void;
  setCloseHandler(handler: () => void): void;
}

type LeaseState = {
  released: boolean;
  closeHandler?: () => void;
};

export class SseConnectionRegistry {
  private readonly accounts = new Map<string, number>();
  private readonly peers = new Map<string, number>();
  private readonly leases = new Set<LeaseState>();
  private active = 0;
  private draining = false;

  constructor(
    private readonly maxGlobal: number,
    private readonly maxPerAccount: number,
    private readonly maxPerPeer: number
  ) {
    for (const [name, value] of [
      ["maxGlobal", maxGlobal],
      ["maxPerAccount", maxPerAccount],
      ["maxPerPeer", maxPerPeer]
    ] as const) {
      if (!Number.isSafeInteger(value) || value < 1 || value > 100_000) {
        throw new Error(`${name} must be an integer between 1 and 100000`);
      }
    }
  }

  get activeConnections(): number {
    return this.active;
  }

  tryAcquire(account: string, peer: string):
    | { lease: SseConnectionLease; rejectedBy: null }
    | { lease: null; rejectedBy: SseLimitScope } {
    if (this.draining || this.active >= this.maxGlobal) {
      return { lease: null, rejectedBy: "global" };
    }
    if ((this.accounts.get(account) ?? 0) >= this.maxPerAccount) {
      return { lease: null, rejectedBy: "account" };
    }
    if ((this.peers.get(peer) ?? 0) >= this.maxPerPeer) {
      return { lease: null, rejectedBy: "ip" };
    }

    this.active += 1;
    this.accounts.set(account, (this.accounts.get(account) ?? 0) + 1);
    this.peers.set(peer, (this.peers.get(peer) ?? 0) + 1);
    const state: LeaseState = { released: false };
    const lease: SseConnectionLease = {
      release: () => {
        if (state.released) return;
        state.released = true;
        this.leases.delete(state);
        this.active -= 1;
        this.decrement(this.accounts, account);
        this.decrement(this.peers, peer);
      },
      setCloseHandler: (handler) => {
        state.closeHandler = handler;
        if (this.draining) handler();
      }
    };
    this.leases.add(state);
    return { lease, rejectedBy: null };
  }

  beginDrain(): void {
    if (this.draining) return;
    this.draining = true;
    for (const lease of [...this.leases]) lease.closeHandler?.();
  }

  private decrement(map: Map<string, number>, key: string): void {
    const next = (map.get(key) ?? 0) - 1;
    if (next <= 0) map.delete(key);
    else map.set(key, next);
  }
}
