// Per-bucket cap + window-refill coverage for the write rate-limit pair and the
// account-creation limit.
import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { Hono } from 'hono';
import {
  accountCreationRateLimit,
  resetRateLimiter,
  sweepStaleBuckets,
} from '../src/middleware/rate-limit.js';
import { countStatus, spendBudget, TRUSTED_PROXY_ENV, write } from './rate-limit-harness.js';

const accountsApp = new Hono();
accountsApp.post('/accounts', accountCreationRateLimit(), (c) => c.body(null, 201));

const WINDOW_MS = 60_000;
const HOUR_MS = 3_600_000;

beforeEach(() => {
  resetRateLimiter();
});
afterEach(() => vi.useRealTimers());

describe('ipWriteRateLimit — IP write bucket (300/min)', () => {
  test('300 writes from one IP across distinct usernames all pass; 301st is 429 with Retry-After', async () => {
    // Frozen clock: the bucket refills 5 tokens/s, so on real timers 300 writes
    // that take over 200 ms (a loaded box) earn a token back and the 301st passes.
    vi.useFakeTimers();
    const ip = '203.0.113.7';

    // Distinct username per write → each username bucket consumes a single token,
    // so the 60/username cap never trips and the 300/IP cap is the sole limiter.
    await spendBudget(300, (i) => write(`ipuser-${i}`, ip), 204);

    // 301st request from the same IP (fresh username) — IP bucket is drained.
    const res = await write('ipuser-300', ip);
    expect(res.status).toBe(429);
    const retryAfter = res.headers.get('Retry-After');
    expect(retryAfter).toBeTruthy();
    expect(Number(retryAfter)).toBeGreaterThan(0);
  });

  test('IP write bucket refills after the window elapses', async () => {
    vi.useFakeTimers();
    const ip = '192.0.2.55';

    // Drain the IP bucket (distinct usernames so the username cap never trips first).
    await spendBudget(300, (i) => write(`ipref-${i}`, ip), 204);

    // Limited within the same window.
    expect((await write('ipref-blocked', ip)).status).toBe(429);

    // Advance past the window → bucket refills → next write passes.
    vi.advanceTimersByTime(WINDOW_MS);
    expect((await write('ipref-after', ip)).status).toBe(204);
  });
});

describe('usernameWriteRateLimit — per-username bucket (60/min)', () => {
  test('per-username bucket refills after the window elapses', async () => {
    vi.useFakeTimers();
    const username = 'refilluser';
    const ip = '198.51.100.4';

    // Exhaust the 60/username bucket (62 total writes stay well under the 300/IP cap).
    await spendBudget(60, () => write(username, ip), 204);

    // 61st within the same window → username bucket empty → 429.
    expect((await write(username, ip)).status).toBe(429);

    // Advance past the window → bucket refills → next write passes.
    vi.advanceTimersByTime(WINDOW_MS);
    expect((await write(username, ip)).status).toBe(204);
  });
});

describe('accountCreationRateLimit — IP account bucket (10/hour)', () => {
  test('account-creation bucket refills after the hour window elapses', async () => {
    vi.useFakeTimers();
    const ip = '198.51.100.99';
    const create = () =>
      accountsApp.request(
        '/accounts',
        { method: 'POST', headers: { 'x-forwarded-for': ip } },
        TRUSTED_PROXY_ENV
      );

    // Drain the 10/hour budget.
    await spendBudget(10, create, 201);
    // 11th within the same hour → bucket empty → 429.
    expect((await create()).status).toBe(429);

    // Advance past the hour window → bucket refills → next creation passes.
    vi.advanceTimersByTime(HOUR_MS);
    expect((await create()).status).toBe(201);
  });
});

describe('token-bucket smoothing — no double-rate burst at the window boundary', () => {
  // The exact finding scenario: drain the bucket at T≈59s, then at T=60s the old
  // fixed-window code would grant a full 60-token reset → 120 reqs in <2s. A token
  // bucket only accrues limit/window per ms, so the boundary grants ~1 token, not 60.
  test('draining at T=59s then crossing T=60s grants ~1 token, not a full reset', async () => {
    vi.useFakeTimers();
    const username = 'burst';
    const ip = '203.0.113.200';

    // Reach T=59s with the bucket untouched (refill caps at the limit, so it is
    // still full), then drain all 60 tokens.
    vi.advanceTimersByTime(59_000);
    await spendBudget(60, () => write(username, ip), 204);
    expect((await write(username, ip)).status).toBe(429);

    // Cross the fixed-window boundary (1s later). A fixed window would reset to
    // 60; the token bucket has accrued exactly 1 token.
    vi.advanceTimersByTime(1_000);
    expect(await countStatus(60, () => write(username, ip), 204)).toBe(1);
  });

  test('tokens accrue proportionally — half a window refills ~half the limit', async () => {
    vi.useFakeTimers();
    const username = 'proportional';
    const ip = '203.0.113.201';

    // Drain the 60/username bucket.
    await spendBudget(60, () => write(username, ip), 204);
    expect((await write(username, ip)).status).toBe(429);

    // Half the window → ~30 tokens back, so exactly 30 writes pass then 429.
    vi.advanceTimersByTime(WINDOW_MS / 2);
    expect(await countStatus(60, () => write(username, ip), 204)).toBe(30);
    expect((await write(username, ip)).status).toBe(429);
  });
});

describe('sweepStaleBuckets — bounded memory', () => {
  test('evicts buckets idle past 2× their window, keeps recent ones', async () => {
    vi.useFakeTimers();
    // The fake clock starts at the real time, so anchor staleness to t0.
    const t0 = Date.now();
    // One key creates entries in both the username and IP write maps.
    await write('staleuser', '203.0.113.10');
    await write('staleuser', '203.0.113.10');

    // Just under 2× the 60s window → nothing is stale yet.
    expect(sweepStaleBuckets(t0 + 2 * WINDOW_MS - 1)).toBe(0);

    // At/after 2× the window the username + IP buckets are fully refilled and
    // therefore safe to drop: 1 username entry + 1 IP entry = 2 removed.
    expect(sweepStaleBuckets(t0 + 2 * WINDOW_MS)).toBe(2);
    expect(sweepStaleBuckets(t0 + 2 * WINDOW_MS)).toBe(0);
  });

  test('hard cap evicts the least-recently-active survivors', async () => {
    vi.useFakeTimers();
    // Seed three distinct username buckets from one shared IP at increasing
    // timestamps so the oldest username is unambiguous and the IP map holds a
    // single (under-cap) entry.
    const t0 = Date.now();
    const ip = '203.0.113.20';
    await write('cap-a', ip);
    vi.advanceTimersByTime(1_000);
    await write('cap-b', ip);
    vi.advanceTimersByTime(1_000);
    await write('cap-c', ip);

    // Cap each map at 2 entries (now=current, so nothing is stale): the username
    // map has 3 → drops the single oldest (cap-a). The IP write map holds 1
    // entry, under the cap, so it is untouched. Total removed = 1.
    expect(sweepStaleBuckets(t0 + 2_000, 2)).toBe(1);

    // A fresh write for the evicted key starts a brand-new full bucket: it and
    // 59 more pass before the 60/username cap trips again.
    expect(await countStatus(61, () => write('cap-a', ip), 204)).toBe(60);
  });

  test('the cap counts a key by its last request, not its first', async () => {
    vi.useFakeTimers();
    const ip = '203.0.113.21';
    await spendBudget(60, () => write('lru-a', ip), 204);
    vi.advanceTimersByTime(10);
    await write('lru-b', ip);
    vi.advanceTimersByTime(10);
    expect((await write('lru-a', ip)).status).toBe(429);

    expect(sweepStaleBuckets(Date.now(), 1)).toBe(1);
    // Dropped instead of lru-b, the key would start over with a full budget.
    expect((await write('lru-a', ip)).status).toBe(429);
  });
});

// The cap used to be applied only by the 5-minute sweeper, so a
// flood of fresh keys grew each map without bound in between. BucketMap.claim()
// enforces it on insert, the same way junctions-cache does.
describe('BucketMap.claim — cap enforced on insert', () => {
  test('a new key past the cap is refused; keys already tracked keep working', async () => {
    resetRateLimiter(2);
    // One username throughout, so only the IP write map approaches the cap.
    expect((await write('capuser', '203.0.113.31')).status).toBe(204);
    expect((await write('capuser', '203.0.113.32')).status).toBe(204);

    const refused = await write('capuser', '203.0.113.33');
    expect(refused.status).toBe(429);
    expect(refused.headers.get('Retry-After')).toBe(String(WINDOW_MS / 1000));

    // Refusal does not displace a live bucket.
    expect((await write('capuser', '203.0.113.31')).status).toBe(204);
    expect((await write('capuser', '203.0.113.32')).status).toBe(204);
  });

  test('a full map admits a new key once a tracked one has gone stale', async () => {
    vi.useFakeTimers();
    resetRateLimiter(2);
    expect((await write('capuser', '203.0.113.41')).status).toBe(204);
    expect((await write('capuser', '203.0.113.42')).status).toBe(204);
    expect((await write('capuser', '203.0.113.43')).status).toBe(429);

    // 2× the window idle → both IP buckets are indistinguishable from fresh
    // ones, so the insert-time eviction frees room without waiting for a sweep.
    vi.advanceTimersByTime(2 * WINDOW_MS);
    expect((await write('capuser', '203.0.113.43')).status).toBe(204);
  });
});
