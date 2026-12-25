// The token buckets behind one rate limiter: refill, eviction, and the per-/48 cap.
//
// TWIN: junctions-cache/src/bucket-map.ts. There is no shared package (see
// rate-limit.ts), so mirror a change here in both; tests/rate-limit-parity.test.js
// at the repo root compares their behaviour. Only this copy has evictOver() and
// clear(), for the sweeper and the module-level maps.

export interface Bucket {
  tokens: number;
  lastRefill: number;
  /** The /48 this bucket counts against; absent when it counts against none. */
  network?: string;
}

// How many /64s of one /48 get a bucket of their own. Above any plausible number
// of simultaneous walkers in one /48, and far below either service's map cap.
const MAX_OWN_BUCKETS_PER_NETWORK = 64;

// Continuously accrue tokens at limit/windowMs per ms, capped at limit. Unlike a
// fixed window this never grants a full reset at a boundary, so a client cannot
// drain the bucket and immediately drain it again (the classic double-rate burst).
function refill(bucket: Bucket, limit: number, windowMs: number, now: number): void {
  const elapsed = now - bucket.lastRefill;
  if (elapsed <= 0) return;
  bucket.tokens = Math.min(limit, bucket.tokens + (elapsed / windowMs) * limit);
  bucket.lastRefill = now;
}

export class BucketMap {
  // Least recently used first: claim() re-inserts a bucket each time it is used,
  // so eviction reads from the front and stops at the first bucket it keeps.
  private readonly buckets = new Map<string, Bucket>();
  private readonly ownPerNetwork = new Map<string, number>();

  /**
   * The bucket to charge for `key`, refilled up to `now`, or null when the map is
   * full of live buckets: a new key is refused rather than displacing one.
   *
   * `network` is the wider group `key` belongs to (the /48 of a /64). Once a
   * network has MAX_OWN_BUCKETS_PER_NETWORK live buckets, its further keys all
   * share one bucket keyed on the network, so one customer cannot fill the map.
   * Pass the key itself when there is no wider group.
   */
  claim(
    key: string, network: string, limit: number, windowMs: number, maxBuckets: number, now: number,
  ): Bucket | null {
    const own = this.use(key, limit, windowMs, now);
    if (own) return own;

    // Before counting, not only when the map is full: idle /64s must not keep
    // their network on the shared bucket.
    this.evictStale(windowMs, now);

    const grouped = network !== key;
    const ownCount = this.ownPerNetwork.get(network) ?? 0;
    const overflow = grouped && ownCount >= MAX_OWN_BUCKETS_PER_NETWORK;
    if (overflow) {
      const shared = this.use(network, limit, windowMs, now);
      if (shared) return shared;
    }
    if (this.buckets.size >= maxBuckets) return null;

    const bucket: Bucket = { tokens: limit, lastRefill: now };
    if (grouped && !overflow) {
      bucket.network = network;
      this.ownPerNetwork.set(network, ownCount + 1);
    }
    this.buckets.set(overflow ? network : key, bucket);
    return bucket;
  }

  /** Drop buckets idle ≥ 2 windows: fully refilled, so the same as a never-seen
   *  key. Returns how many were removed. */
  evictStale(windowMs: number, now: number): number {
    let removed = 0;
    for (const [key, bucket] of this.buckets) {
      if (now - bucket.lastRefill < windowMs * 2) break;
      this.remove(key, bucket);
      removed++;
    }
    return removed;
  }

  /** Drop the least recently used buckets above `cap`. Returns how many. */
  evictOver(cap: number): number {
    let removed = 0;
    for (const [key, bucket] of this.buckets) {
      if (this.buckets.size <= cap) break;
      this.remove(key, bucket);
      removed++;
    }
    return removed;
  }

  clear(): void {
    this.buckets.clear();
    this.ownPerNetwork.clear();
  }

  private use(key: string, limit: number, windowMs: number, now: number): Bucket | undefined {
    const bucket = this.buckets.get(key);
    if (!bucket) return undefined;
    refill(bucket, limit, windowMs, now);
    this.buckets.delete(key);
    this.buckets.set(key, bucket);
    return bucket;
  }

  private remove(key: string, bucket: Bucket): void {
    this.buckets.delete(key);
    if (bucket.network === undefined) return;
    const left = (this.ownPerNetwork.get(bucket.network) ?? 0) - 1;
    if (left > 0) this.ownPerNetwork.set(bucket.network, left);
    else this.ownPerNetwork.delete(bucket.network);
  }
}
