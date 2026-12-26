// Integration tests for the rate limits on the real routes — per-IP account creation, reads and writes, per-username writes.
import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  app,
  createTestAccount,
  makeVisit,
  MISSING_ACCOUNT,
  resetServerState,
  sendAs,
  TRUSTED_PROXY_ENV,
} from './helpers.js';
import { spendBudget } from './rate-limit-harness.js';

const EMPTY_IMPORT = { visits: [], favorites: [], savedLocations: [], history: [] };

// No forwarding header and no peer address, so every call spends the one 'unknown' bucket.
const createAccount = () => app.request('/api/accounts', { method: 'POST' });

beforeEach(async () => {
  // Freeze Date so the token-bucket refill can't grant a token mid-test. These
  // tests fire 60+ real DB-backed requests, which under a loaded serial run
  // (fileParallelism:false) can exceed the ~1s that refills a 60/min bucket and
  // let the request-that-should-429 slip through. Only Date is faked — real
  // timers stay live so pg/hono async I/O is unaffected.
  vi.useFakeTimers({ toFake: ['Date'] });
  await resetServerState();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('rate limiting', () => {
  test('60 writes/min per username — 61st returns 429', async () => {
    const account = await createTestAccount();

    // First 60 requests should succeed
    await spendBudget(60, (i) => sendAs(account, 'PUT', `/visits/v-rl-${i}`, makeVisit(`v-rl-${i}`)), 204);

    // 61st should be rate limited
    const res = await sendAs(account, 'PUT', '/visits/v-rl-60', makeVisit('v-rl-60'));
    expect(res.status).toBe(429);
  });

  test('429 includes Retry-After header', async () => {
    const account = await createTestAccount();

    await spendBudget(60, (i) => sendAs(account, 'PUT', `/visits/v-ra-${i}`, makeVisit(`v-ra-${i}`)), 204);

    const res = await sendAs(account, 'PUT', '/visits/v-ra-60', makeVisit('v-ra-60'));
    expect(res.status).toBe(429);
    const retryAfter = res.headers.get('Retry-After');
    expect(retryAfter).toBeTruthy();
    expect(Number(retryAfter)).toBeGreaterThan(0);
  });

  test('60 reads/min per IP on GET /:username — 61st returns 429', async () => {
    const account = await createTestAccount();

    // First 60 authenticated reads succeed
    await spendBudget(60, () => sendAs(account, 'GET', ''), 200);

    // 61st is rate limited (the limiter runs before auth, keyed on IP)
    const res = await sendAs(account, 'GET', '');
    expect(res.status).toBe(429);
    expect(Number(res.headers.get('Retry-After'))).toBeGreaterThan(0);
  });

  test('X-Forwarded-For chain keys the bucket on the last hop only', async () => {
    const account = await createTestAccount();
    // The fallback for a proxy that sends no X-Real-IP and appends the address it saw to
    // X-Forwarded-For: only the last hop is the proxy's, the earlier ones are client-supplied.
    // The deployed nginx sends no chain — it overwrites both headers with $remote_addr.
    // TRUSTED_PROXY_ENV simulates the proxy socket, so the headers are honoured.
    const chained = { env: TRUSTED_PROXY_ENV, headers: { 'x-forwarded-for': '1.2.3.4, 5.6.7.8' } };

    // Drain the 60 reads/min budget via the chain header.
    await spendBudget(60, () => sendAs(account, 'GET', '', undefined, chained), 200);
    expect((await sendAs(account, 'GET', '', undefined, chained)).status).toBe(429);

    // The last hop alone hits the *same* bucket → still blocked, proving the
    // key is '5.6.7.8' (the hop the proxy appended), not the whole
    // header string or the spoofable first hop.
    const lastAlone = { env: TRUSTED_PROXY_ENV, headers: { 'x-forwarded-for': '5.6.7.8' } };
    expect((await sendAs(account, 'GET', '', undefined, lastAlone)).status).toBe(429);

    // The spoofable first hop alone is a *different* bucket → allowed.
    const firstAlone = { env: TRUSTED_PROXY_ENV, headers: { 'x-forwarded-for': '1.2.3.4' } };
    expect((await sendAs(account, 'GET', '', undefined, firstAlone)).status).toBe(200);
  });

  test('X-Forwarded-For from an untrusted peer is ignored (spoof cannot bypass)', async () => {
    const account = await createTestAccount();
    // Peer is a public IP — attacker-controlled XFF must not mint fresh buckets.
    const untrustedEnv = { incoming: { socket: { remoteAddress: '203.0.113.9' } } };

    await spendBudget(60, (i) => sendAs(account, 'GET', '', undefined, {
      env: untrustedEnv, headers: { 'x-forwarded-for': `10.0.0.${i}` },
    }), 200);
    // 61st still keyed on 203.0.113.9, not the rotating XFF values.
    const blocked = await sendAs(account, 'GET', '', undefined, {
      env: untrustedEnv, headers: { 'x-forwarded-for': '10.0.0.99' },
    });
    expect(blocked.status).toBe(429);
  });

  test('10 account creations/hour per IP — 11th returns 429', async () => {
    await spendBudget(10, createAccount, 201);

    const res = await createAccount();
    expect(res.status).toBe(429);
  });

  test('10 account creations 429 includes Retry-After', async () => {
    await spendBudget(10, createAccount, 201);
    const res = await createAccount();
    expect(res.status).toBe(429);
    const retryAfter = res.headers.get('Retry-After');
    expect(retryAfter).toBeTruthy();
    expect(Number(retryAfter)).toBeGreaterThan(0);
  });

  test('resetServerState restores a spent account-creation budget', async () => {
    // Exhaust account creation limit
    await spendBudget(10, createAccount, 201);
    expect((await createAccount()).status).toBe(429);

    // Reset and try again
    await resetServerState();
    const res = await createAccount();
    expect(res.status).toBe(201);
  });

  // The per-username write bucket used to decrement before
  // accountAuth, so a missing/wrong token against a public username could lock
  // the owner out of cloud-backup writes for a rolling minute. IP still caps
  // unauthenticated probing; the username bucket is owner-only.
  test('unauthenticated writes do not consume the per-username bucket', async () => {
    const account = await createTestAccount();
    const tokenless = { username: account.username };

    await spendBudget(60, (i) => sendAs(tokenless, 'PUT', `/visits/unauth-${i}`, makeVisit(`unauth-${i}`)), 401);

    const res = await sendAs(account, 'PUT', '/visits/owner-after-probe', makeVisit('owner-after-probe'));
    expect(res.status).toBe(204);
  });

  test('wrong-token writes do not consume the per-username bucket', async () => {
    const account = await createTestAccount();
    const wrong = { username: account.username, token: 'not-the-token' };

    await spendBudget(60, (i) => sendAs(wrong, 'PUT', `/visits/wrong-${i}`, makeVisit(`wrong-${i}`)), 401);

    const res = await sendAs(account, 'PUT', '/visits/owner-after-wrong', makeVisit('owner-after-wrong'));
    expect(res.status).toBe(204);
  });

  test('unauthenticated import does not consume the per-username bucket', async () => {
    const account = await createTestAccount();

    await spendBudget(60, () => sendAs({ username: account.username }, 'POST', '/import', EMPTY_IMPORT), 401);

    const res = await sendAs(account, 'PUT', '/visits/owner-after-import-probe', makeVisit('owner-after-import-probe'));
    expect(res.status).toBe(204);
  });

  // DELETE /:username was the only mutating account endpoint
  // without an IP limiter, so unauthenticated callers could issue unbounded
  // accountAuth lookups (same 401 for missing/wrong token as GET). Shares the
  // GET /:username 60/min IP read bucket; limiter runs before auth.
  test('60 DELETEs/min per IP on DELETE /:username — 61st returns 429', async () => {
    const account = await createTestAccount();

    await spendBudget(60, () => sendAs({ username: account.username }, 'DELETE', ''), 401);

    const res = await sendAs({ username: account.username }, 'DELETE', '');
    expect(res.status).toBe(429);
    expect(Number(res.headers.get('Retry-After'))).toBeGreaterThan(0);
  });

  test('DELETE /:username shares the GET /:username IP read bucket', async () => {
    const account = await createTestAccount();

    await spendBudget(60, () => sendAs(account, 'GET', ''), 200);

    const res = await sendAs(account, 'DELETE', '');
    expect(res.status).toBe(429);
  });

  // Tokenless requests are refused before the account lookup, so 300 cost no query.
  test('300 unauthenticated writes/min per IP, shared by PUT, DELETE and import — 301st returns 429', async () => {
    const stranger = { username: MISSING_ACCOUNT.username };

    await spendBudget(300, () => sendAs(stranger, 'PUT', '/visits/probe', makeVisit('probe')), 401);

    expect((await sendAs(stranger, 'PUT', '/visits/probe', makeVisit('probe'))).status).toBe(429);
    expect((await sendAs(stranger, 'DELETE', '/visits/probe')).status).toBe(429);
    expect((await sendAs(stranger, 'POST', '/import', EMPTY_IMPORT)).status).toBe(429);
  });

  test('import shares the 60 writes/min per-username bucket', async () => {
    const account = await createTestAccount();

    await spendBudget(60, () => sendAs(account, 'PUT', '/visits/v-imp', makeVisit('v-imp')), 204);

    expect((await sendAs(account, 'POST', '/import', EMPTY_IMPORT)).status).toBe(429);
  });

  test('GET /:username/archive/:section shares the GET /:username IP read bucket', async () => {
    const account = await createTestAccount();

    await spendBudget(60, () => sendAs(account, 'GET', ''), 200);

    expect((await sendAs(account, 'GET', '/archive/visits')).status).toBe(429);
  });
});
