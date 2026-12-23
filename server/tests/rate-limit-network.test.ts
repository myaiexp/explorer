// Writes and account creation are limited per IPv6 /48, so stepping through /64s gains nothing
import { beforeEach, describe, expect, test } from 'vitest';
import { Hono } from 'hono';
import {
  accountCreationRateLimit,
  ipWriteRateLimit,
  readRateLimit,
  resetRateLimiter,
} from '../src/middleware/rate-limit.js';
import { TRUSTED_PROXY_ENV } from './helpers.js';

const app = new Hono();
app.put('/write', ipWriteRateLimit(), (c) => c.body(null, 204));
app.post('/accounts', accountCreationRateLimit(), (c) => c.body(null, 201));
app.get('/read', readRateLimit(), (c) => c.body(null, 200));

beforeEach(() => resetRateLimiter());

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

  test('does not share the read limit, which stores nothing', async () => {
    expect(await refusedOf(100, 'GET', '/read', sameNetwork)).toBe(0);
  });
});
