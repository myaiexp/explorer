// What stepping through the /64s of one IPv6 /48 gains: nothing for writes and account
// creation, and at most 64 separate budgets for reads
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { Hono } from 'hono';
import {
  accountCreationRateLimit,
  ipWriteRateLimit,
  readRateLimit,
  resetRateLimiter,
} from '../src/middleware/rate-limit.js';
import { TRUSTED_PROXY_ENV } from './rate-limit-harness.js';

const app = new Hono();
app.put('/write', ipWriteRateLimit(), (c) => c.body(null, 204));
app.post('/accounts', accountCreationRateLimit(), (c) => c.body(null, 201));
app.get('/read', readRateLimit(), (c) => c.body(null, 200));

beforeEach(() => resetRateLimiter());
afterEach(() => vi.useRealTimers());

async function refusedOf(count: number, method: string, path: string, ip: (i: number) => string) {
  let refused = 0;
  for (let i = 0; i < count; i++) {
    const res = await app.request(path, { method, headers: { 'x-real-ip': ip(i) } }, TRUSTED_PROXY_ENV);
    if (res.status === 429) refused++;
  }
  return refused;
}

const sameNetwork = (i: number) => `2001:db8:1:${i.toString(16)}::1`;
const otherNetworks = (i: number) => `2001:db8:${i.toString(16)}::1`;

describe('one /64 per request inside one /48', () => {
  test('shares the account-creation limit', async () => {
    expect(await refusedOf(20, 'POST', '/accounts', sameNetwork)).toBe(10);
    expect(await refusedOf(20, 'POST', '/accounts', otherNetworks)).toBeLessThanOrEqual(1);
  });

  test('shares the write limit', async () => {
    expect(await refusedOf(400, 'PUT', '/write', sameNetwork)).toBeGreaterThan(50);
  });

  test('leaves each of the first 64 its own read limit; the rest share one', async () => {
    vi.useFakeTimers();
    expect(await refusedOf(64, 'GET', '/read', sameNetwork)).toBe(0);
    expect(await refusedOf(61, 'GET', '/read', (i) => sameNetwork(64 + i))).toBe(1);
    expect(await refusedOf(59, 'GET', '/read', () => sameNetwork(0))).toBe(0);
    expect(await refusedOf(1, 'GET', '/read', () => '2001:db8:2:1::1')).toBe(0);
  });

  test('cannot fill the read map and lock out an unrelated client', async () => {
    resetRateLimiter(100);
    await refusedOf(200, 'GET', '/read', sameNetwork);
    expect(await refusedOf(1, 'GET', '/read', () => '203.0.113.7')).toBe(0);
  });

  test('gets its own read limits again once its earlier /64s are idle', async () => {
    vi.useFakeTimers();
    await refusedOf(64, 'GET', '/read', sameNetwork);
    vi.advanceTimersByTime(120_000);
    // One shared budget would refuse the 61st of these; two own budgets refuse none.
    expect(await refusedOf(80, 'GET', '/read', (i) => sameNetwork(64 + (i % 2)))).toBe(0);
  });
});
