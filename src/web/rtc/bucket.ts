/** Mirrors a server rate limit, so the client holds back instead of being refused. */
export class TokenBucket {
  private tokens: number;
  private refilledAt = Date.now();

  constructor(
    private readonly burst: number,
    private readonly refillMs: number,
  ) {
    this.tokens = burst;
  }

  take(): boolean {
    const now = Date.now();
    const refill = Math.floor((now - this.refilledAt) / this.refillMs);
    if (refill > 0) {
      this.tokens = Math.min(this.burst, this.tokens + refill);
      this.refilledAt = this.tokens === this.burst ? now : this.refilledAt + refill * this.refillMs;
    }
    if (this.tokens < 1) return false;
    this.tokens--;
    return true;
  }
}
