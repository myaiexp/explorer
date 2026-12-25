// @vitest-environment node
// Tests for src/overpass.ts's local-first targeting — the public fallback and the status-probe pacing of its retries.
//
// getStatusWaitSec runs on a retry that follows a failed PUBLIC attempt; its
// return value is emitted verbatim as the `wait_sec` field of the
// 'overpass_retry' log line → observe it via the mocked log module.

import { describe, test, expect, vi } from 'vitest';
import { fetchJunctionsFromOverpass, runOverpassQuery } from '../src/overpass.js';
import { isLocalDown, LOCAL_URL, FALLBACK_URL, STATUS_URL } from '../src/overpass-target.js';
import { log } from '../src/log.js';
import {
    BBOX,
    QUERY,
    okJson,
    errStatus,
    usePublic,
    installFetch,
    urlCalls,
    installFetchLifecycle,
} from './helpers/overpass-fetch.js';

// Mock log so we can read the per-retry wait_sec (= getStatusWaitSec()'s return)
// and so test runs don't spew structured log lines to stdout.
vi.mock('../src/log.js', () => ({ log: vi.fn(), getRecentLogs: vi.fn() }));

const statusCalls = (m: ReturnType<typeof vi.fn>): number => urlCalls(m, STATUS_URL);

const retryWaits = (): number[] =>
    (log as unknown as ReturnType<typeof vi.fn>).mock.calls
        .filter((c) => c[1] && c[1].event === 'overpass_retry')
        .map((c) => c[1].wait_sec as number);

installFetchLifecycle();

// ── local-first target + public fallback ────────────────────────────────────

describe('runOverpassQuery — local-first with public fallback', () => {
    const ONE_NODE = { elements: [{ type: 'node', id: 7, lat: 60.1, lon: 24.1 }] };

    test('a connection failure against local marks it down and retries against public', async () => {
        const fetchMock = installFetch({
            local: 'reject',
            fallback: [okJson(ONE_NODE)],
            statusBody: '',
        });
        const p = runOverpassQuery(QUERY);
        await vi.runAllTimersAsync();
        const elements = await p;
        expect(elements).toHaveLength(1);
        expect(isLocalDown()).toBe(true);
        expect(urlCalls(fetchMock, LOCAL_URL)).toBe(1);
        expect(urlCalls(fetchMock, FALLBACK_URL)).toBe(1);
    });

    test('a local 5xx also trips the latch', async () => {
        const fetchMock = installFetch({
            local: [errStatus(502)],
            fallback: [okJson(ONE_NODE)],
            statusBody: '',
        });
        const p = runOverpassQuery(QUERY);
        await vi.runAllTimersAsync();
        expect(await p).toHaveLength(1);
        expect(isLocalDown()).toBe(true);
        expect(urlCalls(fetchMock, LOCAL_URL)).toBe(1);
        expect(urlCalls(fetchMock, FALLBACK_URL)).toBe(1);
    });

    test('a local 504 is both retryable and a latch trip — the retry lands on public', async () => {
        // 504 is pushback and a 5xx at once. It has to latch as well as retry, or
        // the retry goes back to a gateway we already know is timing out.
        const fetchMock = installFetch({
            local: [errStatus(504)],
            fallback: [okJson(ONE_NODE)],
            statusBody: '',
        });
        const p = runOverpassQuery(QUERY);
        await vi.runAllTimersAsync();
        expect(await p).toHaveLength(1);
        expect(isLocalDown()).toBe(true);
        expect(urlCalls(fetchMock, LOCAL_URL)).toBe(1);
        expect(urlCalls(fetchMock, FALLBACK_URL)).toBe(1);
    });

    test('a local 400 does NOT trip the latch — it is our query that is wrong', async () => {
        // Latching here would ship a query we already know is malformed to a
        // public server, and cost us five minutes of local for nothing.
        const fetchMock = installFetch({ local: [errStatus(400)], statusBody: '' });
        const errP = runOverpassQuery('bad').then(() => null, (e) => e);
        await vi.runAllTimersAsync();
        expect((await errP as Error).message).toMatch(/overpass http 400/);
        expect(isLocalDown()).toBe(false);
        expect(urlCalls(fetchMock, FALLBACK_URL)).toBe(0);
    });

    test('local retries do not sleep on the public status probe', async () => {
        // 429 is retryable but not a 5xx, so all three attempts stay on local.
        const fetchMock = installFetch({
            local: [errStatus(429), errStatus(429), okJson(ONE_NODE)],
            statusBody: 'Slot available after: 2024-01-01T00:00:00Z, in 40 seconds',
        });
        const t0 = Date.now();
        const p = runOverpassQuery(QUERY);
        await vi.runAllTimersAsync();
        expect(await p).toHaveLength(1);
        expect(urlCalls(fetchMock, LOCAL_URL)).toBe(3);
        // The slot concept is public-only: never probed, never slept on.
        expect(statusCalls(fetchMock)).toBe(0);
        expect(retryWaits()).toEqual([0, 0]);
        // Two public back-offs would have burned 84 s of wall clock here.
        expect(Date.now() - t0).toBeLessThan(15_000);
        expect(isLocalDown()).toBe(false);
    });

    test('public-path retries keep the existing status-probe pacing', async () => {
        usePublic();
        const fetchMock = installFetch({
            fallback: [errStatus(429), okJson(ONE_NODE)],
            statusBody: 'Slot available after: 2024-01-01T00:00:00Z, in 8 seconds',
        });
        const t0 = Date.now();
        const p = runOverpassQuery(QUERY);
        await vi.runAllTimersAsync();
        expect(await p).toHaveLength(1);
        expect(statusCalls(fetchMock)).toBe(1);
        expect(retryWaits()).toEqual([10]);        // 8 + 2
        expect(Date.now() - t0).toBeGreaterThanOrEqual(10_000);
    });

    // The latch window is exactly when self-hosted Overpass is down, so the
    // handover must not be the slow path: probing the public status endpoint
    // here would stall the FIRST request of every 5-minute window by 15 s,
    // making the fallback visibly slow precisely when it is load-bearing.
    // Local failing is not a slot signal — only public can produce one.
    test('the local→public handover does not pay the public status probe', async () => {
        const fetchMock = installFetch({
            local: 'reject',
            fallback: [okJson(ONE_NODE)],
            statusBody: 'Slot available after: 2024-01-01T00:00:00Z, in 40 seconds',
        });
        const t0 = Date.now();
        const p = runOverpassQuery(QUERY);
        await vi.runAllTimersAsync();
        expect(await p).toHaveLength(1);
        expect(statusCalls(fetchMock)).toBe(0);
        expect(retryWaits()).toEqual([0]);
        expect(Date.now() - t0).toBeLessThan(15_000);
    });

    // ...but once we are ON public, a public push-back is still honoured.
    test('a public 429 after the handover restores the probe', async () => {
        const fetchMock = installFetch({
            local: 'reject',
            fallback: [errStatus(429), okJson(ONE_NODE)],
            statusBody: 'Slot available after: 2024-01-01T00:00:00Z, in 8 seconds',
        });
        const p = runOverpassQuery(QUERY);
        await vi.runAllTimersAsync();
        expect(await p).toHaveLength(1);
        // Attempt 1 (the handover) skips it; attempt 2 follows a public 429.
        expect(statusCalls(fetchMock)).toBe(1);
        expect(retryWaits()).toEqual([0, 10]);
    });

    test('a fallback that also fails surfaces the public failure, latch still set', async () => {
        const fetchMock = installFetch({
            local: 'reject',
            fallback: [errStatus(429)],
            statusBody: '',
        });
        const errP = runOverpassQuery(QUERY).then(() => null, (e) => e);
        await vi.runAllTimersAsync();
        // lastErr (the local connection failure) is preferred over the generic
        // sentinel, exactly as before the split.
        expect((await errP as Error).message).toMatch(/ECONNREFUSED/);
        expect(urlCalls(fetchMock, LOCAL_URL)).toBe(1);
        expect(urlCalls(fetchMock, FALLBACK_URL)).toBe(2);
        expect(isLocalDown()).toBe(true);
    });

    test('once latched, a later call starts on public without probing local again', async () => {
        usePublic();
        const fetchMock = installFetch({ fallback: [okJson(ONE_NODE)] });
        const p = runOverpassQuery(QUERY);
        await vi.runAllTimersAsync();
        expect(await p).toHaveLength(1);
        expect(urlCalls(fetchMock, LOCAL_URL)).toBe(0);
        expect(urlCalls(fetchMock, FALLBACK_URL)).toBe(1);
    });

    test('fetchJunctionsFromOverpass goes through runOverpassQuery, so /junctions falls back too', async () => {
        const fetchMock = installFetch({
            local: 'reject',
            fallback: [okJson({
                elements: [
                    { type: 'way', id: 1, nodes: [7, 8] },
                    { type: 'way', id: 2, nodes: [7, 9] },
                    { type: 'node', id: 7, lat: 60.4, lon: 24.4 },
                ],
            })],
            statusBody: '',
        });
        const p = fetchJunctionsFromOverpass(BBOX, 'default');
        await vi.runAllTimersAsync();
        expect(await p).toEqual([{ lat: 60.4, lng: 24.4 }]);
        expect(urlCalls(fetchMock, FALLBACK_URL)).toBe(1);
    });
});

// ── getStatusWaitSec (observed via the overpass_retry wait_sec log field) ────
// Note: it parses the /status endpoint *body* ("Slot available after: …, in N
// seconds"), not the Retry-After header (the finding's phrasing).
//
// Public-path only now: the probe is never reached from a local retry, so every
// case here trips the latch first.

describe('getStatusWaitSec (via overpass_retry wait_sec, public path)', () => {
    async function firstRetryWait(opts: { statusBody?: string; statusThrows?: boolean }) {
        usePublic();
        installFetch({ fallback: [errStatus(429), okJson({ elements: [] })], ...opts });
        const p = fetchJunctionsFromOverpass(BBOX, 'default');
        await vi.runAllTimersAsync();
        await p;
        return retryWaits()[0];
    }

    test('parses "in N seconds" from the status body and adds 2', async () => {
        const wait = await firstRetryWait({
            statusBody: 'Slot available after: 2024-01-01T00:00:00Z, in 8 seconds',
        });
        expect(wait).toBe(10); // 8 + 2
    });

    test('clamps very long waits to 60s', async () => {
        const wait = await firstRetryWait({
            statusBody: 'Slot available after: 2024-01-01T00:00:00Z, in 100 seconds',
        });
        expect(wait).toBe(60); // min(100 + 2, 60)
    });

    test('falls back to 15s when the status body does not match', async () => {
        const wait = await firstRetryWait({ statusBody: 'nothing parseable here' });
        expect(wait).toBe(15);
    });

    test('falls back to 15s when the status fetch throws', async () => {
        const wait = await firstRetryWait({ statusThrows: true });
        expect(wait).toBe(15);
    });
});
