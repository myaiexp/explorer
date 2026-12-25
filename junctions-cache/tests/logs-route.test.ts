// @vitest-environment node
// Integration tests for GET /logs (src/app.ts), driven through createApp():
// n-param parsing, the LOGS_TOKEN bearer gate and the per-IP limit. log.js is mocked so the tests
// can assert what getRecentLogs receives.

import { describe, test, expect, vi, beforeEach } from 'vitest';
import { installIsolatedLifecycle, type AppFetch } from './helpers/isolated-app.js';
import { get, loadServer } from './helpers/meta-routes.js';

vi.mock('../src/overpass.js', () => ({ fetchJunctionsFromOverpass: vi.fn() }));
vi.mock('../src/log.js', () => ({ log: vi.fn(), getRecentLogs: vi.fn() }));

// Fake timers keep the cache's debounced save from ever firing (no real fs
// write, no dangling handle). The lifecycle also drops LOGS_TOKEN so a /logs
// test cannot reopen the gate for the next file.
installIsolatedLifecycle({ fakeTimers: true });

// get() with explicit request headers (e.g. an Authorization bearer for /logs).
async function getWith(fetch: AppFetch, path: string, headers: Record<string, string>): Promise<{ status: number; body: any }> {
    const res = await fetch(new Request('http://localhost' + path, { headers }));
    return { status: res.status, body: await res.json() };
}

// ── GET /logs — n-param parsing (authorized) ──────────────────────────────────
// app.ts parses `n` and applies a NaN fallback (→ 100) before handing it to
// getRecentLogs; the clamp to [1,500] lives in log.ts (out of scope here, mocked).
// /logs is CLOSED by default (see the auth-gate block below), so these parse-path
// tests must present the LOGS_TOKEN bearer to reach getRecentLogs at all.
// SUT vs finding: there is NO log file — getRecentLogs reads an in-memory ring
// buffer, so "absent log file" maps to "empty ring ⇒ []" (last test below).

describe('GET /logs — n parsing', () => {
    const AUTH = { Authorization: 'Bearer sekret' };
    beforeEach(() => { process.env.LOGS_TOKEN = 'sekret'; });

    test('valid n is parsed and passed through to getRecentLogs', async () => {
        const { fetch, getRecentLogs } = await loadServer();
        getRecentLogs.mockReturnValue([{ ts: 't', level: 'INFO', fields: {} }]);
        const { status, body } = await getWith(fetch, '/logs?n=5', AUTH);
        expect(status).toBe(200);
        expect(getRecentLogs).toHaveBeenCalledWith(5);
        expect(body).toEqual({ logs: [{ ts: 't', level: 'INFO', fields: {} }] });
    });

    test('non-numeric n falls back to the default of 100', async () => {
        const { fetch, getRecentLogs } = await loadServer();
        getRecentLogs.mockReturnValue([]);
        const { status } = await getWith(fetch, '/logs?n=abc', AUTH);
        expect(status).toBe(200);
        expect(getRecentLogs).toHaveBeenCalledWith(100);
    });

    test('absent n defaults to 100', async () => {
        const { fetch, getRecentLogs } = await loadServer();
        getRecentLogs.mockReturnValue([]);
        await getWith(fetch, '/logs', AUTH);
        expect(getRecentLogs).toHaveBeenCalledWith(100);
    });

    test('empty ring (no logs yet — there is no log file) → { logs: [] }', async () => {
        const { fetch, getRecentLogs } = await loadServer();
        getRecentLogs.mockReturnValue([]);
        const { status, body } = await getWith(fetch, '/logs?n=10', AUTH);
        expect(status).toBe(200);
        expect(body).toEqual({ logs: [] });
    });
});

// ── GET /logs — LOGS_TOKEN bearer gate (closed by default) ─────────────────────
// /logs echoes anchored-lookup events that include the walker's `start` (~110 m,
// ≈ home) + radius and is publicly reachable via the VPS proxy, so it is CLOSED
// by default: unset LOGS_TOKEN ⇒ 401 without touching getRecentLogs. Setting
// LOGS_TOKEN reopens it behind Authorization: Bearer <LOGS_TOKEN> (constant-time),
// which still 401s on a missing/wrong token, never reading logs.

describe('GET /logs — LOGS_TOKEN auth gate', () => {
    test('unset LOGS_TOKEN → 401 by default (closed), no log read', async () => {
        // The isolated-app lifecycle deletes LOGS_TOKEN after each test, so it is unset here.
        const { fetch, getRecentLogs } = await loadServer();
        const { status, body } = await get(fetch, '/logs');
        expect(status).toBe(401);
        expect(body).toEqual({ error: 'unauthorized' });
        expect(getRecentLogs).not.toHaveBeenCalled();
    });

    test('with LOGS_TOKEN set, a missing token → 401 and no log read', async () => {
        process.env.LOGS_TOKEN = 'sekret';
        const { fetch, getRecentLogs } = await loadServer();
        const { status, body } = await get(fetch, '/logs');
        expect(status).toBe(401);
        expect(body).toEqual({ error: 'unauthorized' });
        expect(getRecentLogs).not.toHaveBeenCalled();
    });

    test('with LOGS_TOKEN set, a wrong token → 401', async () => {
        process.env.LOGS_TOKEN = 'sekret';
        const { fetch, getRecentLogs } = await loadServer();
        const { status } = await getWith(fetch, '/logs', { Authorization: 'Bearer nope' });
        expect(status).toBe(401);
        expect(getRecentLogs).not.toHaveBeenCalled();
    });

    test('with LOGS_TOKEN set, the correct bearer token → 200 and serves logs', async () => {
        process.env.LOGS_TOKEN = 'sekret';
        const { fetch, getRecentLogs } = await loadServer();
        getRecentLogs.mockReturnValue([{ ts: 't', level: 'INFO', fields: {} }]);
        const { status, body } = await getWith(fetch, '/logs?n=5', { Authorization: 'Bearer sekret' });
        expect(status).toBe(200);
        expect(getRecentLogs).toHaveBeenCalledWith(5);
        expect(body).toEqual({ logs: [{ ts: 't', level: 'INFO', fields: {} }] });
    });
});

// ── GET /logs — per-IP limit ──────────────────────────────────────────────────
// The limiter runs before the token check, so it is what slows guessing of
// LOGS_TOKEN. Date is frozen by the fake timers: a slow run earns no token back.

describe('GET /logs — per-IP rate limit', () => {
    test('refused requests spend the budget: the 31st in a minute → 429, right token or not', async () => {
        process.env.LOGS_TOKEN = 'sekret';
        const { fetch, getRecentLogs } = await loadServer();
        const statuses: number[] = [];
        for (let i = 0; i < 30; i++) {
            statuses.push((await getWith(fetch, '/logs', { Authorization: `Bearer guess-${i}` })).status);
        }
        expect(statuses).toEqual(Array(30).fill(401));

        const { status } = await getWith(fetch, '/logs', { Authorization: 'Bearer sekret' });
        expect(status).toBe(429);
        expect(getRecentLogs).not.toHaveBeenCalled();
    });
});
