// The per-network cap on bytes written: a rewrite stores nothing new but still grows the database
import { beforeEach, describe, expect, test } from 'vitest';
import {
  createTestAccount,
  resetRateLimiter,
  sendAs,
  TRUSTED_PROXY_ENV,
  truncateAll,
  type TestAccount,
} from './helpers.js';
import { WRITE_VOLUME_BYTES_PER_HOUR } from '../src/lib/limits.js';

const MIB = 1024 * 1024;

beforeEach(async () => {
  await truncateAll();
  resetRateLimiter();
});

// Trailing spaces are part of the body, so the volume is spent without storing it.
const padded = (body: unknown, bytes: number) => JSON.stringify(body).padEnd(bytes, ' ');

const from = (ip: string) => ({ env: TRUSTED_PROXY_ENV, headers: { 'x-real-ip': ip } });

const bigImport = (account: TestAccount, ip: string) =>
  sendAs(account, 'POST', '/import', undefined, { ...from(ip), rawBody: padded({}, 4 * MIB) });

async function spendVolume(account: TestAccount, ip: string): Promise<void> {
  for (let sent = 0; sent < WRITE_VOLUME_BYTES_PER_HOUR; sent += 4 * MIB) {
    expect((await bigImport(account, ip)).status).toBe(204);
  }
}

describe('bytes written from one network', () => {
  test('are capped across its accounts, for imports and PUTs, with a Retry-After', async () => {
    const first = await createTestAccount();
    const second = await createTestAccount();
    await spendVolume(first, '203.0.113.5');

    const res = await bigImport(second, '203.0.113.5');
    expect(res.status).toBe(429);
    expect(Number(res.headers.get('Retry-After'))).toBeGreaterThan(0);
    const put = await sendAs(second, 'PUT', '/favorites/a', undefined, {
      ...from('203.0.113.5'), rawBody: padded({ destName: 'park' }, MIB),
    });
    expect(put.status).toBe(429);
    expect((await bigImport(second, '203.0.113.6')).status).toBe(204);
  });

  test('are counted per IPv6 /48', async () => {
    const account = await createTestAccount();
    await spendVolume(account, '2001:db8:1:2::3');
    expect((await bigImport(account, '2001:db8:1:ff00::9')).status).toBe(429);
    expect((await bigImport(account, '2001:db8:2::1')).status).toBe(204);
  });

  test('do not stop deletes, which carry no body', async () => {
    const account = await createTestAccount();
    await spendVolume(account, '203.0.113.5');
    expect((await sendAs(account, 'DELETE', '/visits/v', undefined, from('203.0.113.5'))).status).toBe(204);
  });

  test('are not spent by a request with a wrong token', async () => {
    const account = await createTestAccount();
    for (let sent = 0; sent < 2 * WRITE_VOLUME_BYTES_PER_HOUR; sent += 4 * MIB) {
      const res = await bigImport({ ...account, token: 'wrong' }, '203.0.113.5');
      expect(res.status).toBe(401);
    }
    expect((await bigImport(account, '203.0.113.5')).status).toBe(204);
  });
});
