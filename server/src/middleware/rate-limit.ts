// Token-bucket rate limiting with bounded, self-evicting buckets.
//
// TWIN: junctions-cache/src/rate-limit.ts carries the same token-bucket core.
// Deliberately independent — separate deployables on separate boxes (that ships
// to shelly, this to the VPS), each with its own lockfile / `--frozen-lockfile`
// deploy / per-package `tsc` rootDir, so there is no workspace to share through.
// MIRROR any fix to the shared core in BOTH files: the forwarding-header parsing
// (X-Real-IP, then the last XFF hop; here in lib/client-ip.ts), the Retry-After
// deficit math, and everything in lib/bucket-map.ts, which has its own twin
// (accrual, staleness, the cap on insert, the per-/48 cap). Do NOT sync the
// per-service policy: MAX_BUCKETS (50k here vs 10k there), the byte-cost bucket
// (`cost`, writeVolumeLimit) here, the extra periodic sweeper here, module-level
// maps + REGISTRY here vs factory-owned maps there, and how a request earns trust for
// its forwarding headers — the /run/wander-api.sock listener here (loopback is
// NOT trusted) vs the TRUSTED_PROXIES peer list there.
import type { Context, Next } from 'hono';
import { BucketMap } from '../lib/bucket-map.js';
import { clientIp, clientNetwork } from '../lib/client-ip.js';
import { WRITE_VOLUME_BYTES_PER_HOUR } from '../lib/limits.js';

// Window lengths, hoisted so the middlewares and the sweeper agree on them.
const MINUTE = 60_000;
const HOUR = 3_600_000;

const usernameBuckets = new BucketMap();
const ipWriteBuckets = new BucketMap();
const ipAccountBuckets = new BucketMap();
const ipReadBuckets = new BucketMap();
const networkVolumeBuckets = new BucketMap();

// Pairs each bucket map with the window it is consumed under, so the sweeper
// can decide staleness per map (a bucket idle ≥ its window is fully refilled
// and therefore indistinguishable from a never-seen key).
const REGISTRY: ReadonlyArray<{ buckets: BucketMap; windowMs: number }> = [
  { buckets: usernameBuckets, windowMs: MINUTE },
  { buckets: ipWriteBuckets, windowMs: MINUTE },
  { buckets: ipReadBuckets, windowMs: MINUTE },
  { buckets: ipAccountBuckets, windowMs: HOUR },
  { buckets: networkVolumeBuckets, windowMs: HOUR },
];

// Hard ceiling per map. Far above any realistic active-client count for a
// 1–2 minute window, but bounds heap under a many-address flood. Enforced on
// insert by BucketMap.claim() and again by the sweeper.
const MAX_BUCKETS = 50_000;

// The active ceiling. Only tests lower it, through resetRateLimiter().
let maxBuckets = MAX_BUCKETS;

export function resetRateLimiter(cap = MAX_BUCKETS): void {
  usernameBuckets.clear();
  ipWriteBuckets.clear();
  ipAccountBuckets.clear();
  ipReadBuckets.clear();
  networkVolumeBuckets.clear();
  maxBuckets = cap;
}

// Evict buckets idle long enough to be indistinguishable from a fresh one, then
// enforce the hard cap by dropping the least-recently-active survivors. Returns
// the number of entries removed. `cap` is injectable for testing.
export function sweepStaleBuckets(now = Date.now(), cap = maxBuckets): number {
  let removed = 0;
  for (const { buckets, windowMs } of REGISTRY) {
    removed += buckets.evictStale(windowMs, now) + buckets.evictOver(cap);
  }
  return removed;
}

let sweepTimer: ReturnType<typeof setInterval> | undefined;

// Start periodic eviction of stale rate-limit buckets. Idempotent; the timer is
// unref'd so it never keeps the process alive. Called once from the server entry
// point (pinned by tests/bucket-sweeper.test.ts). Tests drive sweepStaleBuckets()
// directly; if a test starts the interval it must call stopBucketSweeper() so
// the timer is not left running.
export function startBucketSweeper(intervalMs = 5 * MINUTE): void {
  if (sweepTimer) return;
  sweepTimer = setInterval(() => sweepStaleBuckets(), intervalMs);
  sweepTimer.unref?.();
}

// Test-facing counterpart of startBucketSweeper — clears the interval and
// resets the idempotency latch so a later start can arm a new timer.
export function stopBucketSweeper(): void {
  if (!sweepTimer) return;
  clearInterval(sweepTimer);
  sweepTimer = undefined;
}

// Charge `cost` to the bucket for `key`, or answer 429. `network` is the wider group
// a /64 key belongs to (see BucketMap.claim); omit it for keys that have none.
function limited(
  c: Context,
  buckets: BucketMap,
  key: string,
  limit: number,
  windowMs: number,
  { cost = 1, network = key }: { cost?: number; network?: string } = {}
) {
  const bucket = buckets.claim(key, network, limit, windowMs, maxBuckets, Date.now());
  if (bucket && bucket.tokens >= cost) {
    bucket.tokens -= cost;
    return null;
  }
  // A full map has no bucket to compute from, so it answers one whole window.
  const msNeeded = bucket ? ((cost - bucket.tokens) / limit) * windowMs : windowMs;
  const secs = Math.max(1, Math.ceil(msNeeded / 1000));
  return c.json({ error: 'Rate limit exceeded' }, 429, { 'Retry-After': String(secs) });
}

/** 300 writes/min per network. Mount BEFORE accountAuth so unauthenticated
 *  probing is bounded without touching the per-username bucket. */
export function ipWriteRateLimit() {
  return async (c: Context, next: Next) => {
    const denied = limited(c, ipWriteBuckets, clientNetwork(c), 300, MINUTE);
    if (denied) return denied;
    await next();
  };
}

/** 60 writes/min per username. Mount AFTER accountAuth so a missing/wrong
 *  token cannot lock the account owner out of cloud-backup writes. */
export function usernameWriteRateLimit() {
  return async (c: Context, next: Next) => {
    const username = c.req.param('username') ?? 'unknown';
    const denied = limited(c, usernameBuckets, username, 60, MINUTE);
    if (denied) return denied;
    await next();
  };
}

/** Body bytes written per hour per network. Mount AFTER accountAuth, so a wrong
 *  token cannot spend a shared address's allowance, and after bodyLimit, which
 *  bounds what this reads. Hono keeps the bytes for the handler's c.req.json(). */
export function writeVolumeLimit() {
  return async (c: Context, next: Next) => {
    const bytes = (await c.req.arrayBuffer()).byteLength;
    const denied = limited(
      c, networkVolumeBuckets, clientNetwork(c), WRITE_VOLUME_BYTES_PER_HOUR, HOUR, { cost: bytes },
    );
    if (denied) return denied;
    await next();
  };
}

/** 60 reads/min per IP (IPv6: per /64, and past 64 active /64s in one /48 the rest
 *  share one budget) — throttles probing of GET /:username and DELETE /:username */
export function readRateLimit() {
  return async (c: Context, next: Next) => {
    const denied = limited(c, ipReadBuckets, clientIp(c), 60, MINUTE, {
      network: clientNetwork(c),
    });
    if (denied) return denied;
    await next();
  };
}

/** 10 account creations/hour per network */
export function accountCreationRateLimit() {
  return async (c: Context, next: Next) => {
    const denied = limited(c, ipAccountBuckets, clientNetwork(c), 10, HOUR);
    if (denied) return denied;
    await next();
  };
}
