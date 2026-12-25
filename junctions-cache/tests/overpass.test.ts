// @vitest-environment node
// Tests for junctions-cache/src/overpass.ts — parseJunctions and the request
// + retry path of fetchJunctionsFromOverpass.
//
// Every internal here is reachable through the exported entry point
// fetchJunctionsFromOverpass — so the SUT is imported normally and is never
// modified on disk (git diff stays empty): parseJunctions runs on the HTTP-200
// path → drive it with crafted `elements`.
//
// Targeting: overpass.ts is local-first, so with a clear latch every request goes
// to LOCAL_URL and only a tripped latch sends it to FALLBACK_URL. Each test below
// therefore states its target explicitly — tests about *generic* retry semantics
// run wherever they read most naturally, tests about public slot pacing call
// usePublic() first.
//
// fetch is fully mocked (no real HTTP); fake timers skip the retry back-off sleeps.

import { describe, test, expect, vi } from 'vitest';
import {
    fetchJunctionsFromOverpass,
    HIGHWAY_EXCLUDE,
    OVERPASS_MAX_BYTES,
} from '../src/overpass.js';
import { isLocalDown, LOCAL_URL, FALLBACK_URL, STATUS_URL } from '../src/overpass-target.js';
import {
    BBOX,
    okJson,
    errStatus,
    usePublic,
    installFetch,
    urlCalls,
    installFetchLifecycle,
} from './helpers/overpass-fetch.js';

// Mock log so test runs don't spew structured log lines to stdout.
vi.mock('../src/log.js', () => ({ log: vi.fn(), getRecentLogs: vi.fn() }));

installFetchLifecycle();

// ── parseJunctions (exercised through the HTTP-200 path) ─────────────────────
// Target-agnostic: served from local, which is where a healthy deployment reads.

describe('parseJunctions (via fetchJunctionsFromOverpass 200 path)', () => {
    async function junctionsFrom(elements: unknown[]) {
        installFetch({ local: [okJson({ elements })] });
        const p = fetchJunctionsFromOverpass(BBOX, 'default');
        await vi.runAllTimersAsync();
        return p;
    }

    test('a node shared by ≥2 ways is identified as a junction', async () => {
        const out = await junctionsFrom([
            { type: 'way', id: 100, nodes: [1, 2] },
            { type: 'way', id: 101, nodes: [1, 3] },
            { type: 'node', id: 1, lat: 60.5, lon: 24.5 },
            { type: 'node', id: 2, lat: 60.6, lon: 24.6 },
            { type: 'node', id: 3, lat: 60.7, lon: 24.7 },
        ]);
        expect(out).toEqual([{ lat: 60.5, lng: 24.5 }]);
    });

    test('a junction at lat=0/lon=0 is still identified (guards the != null check)', async () => {
        const out = await junctionsFrom([
            { type: 'way', id: 100, nodes: [1, 2] },
            { type: 'way', id: 101, nodes: [1, 9] },
            { type: 'node', id: 1, lat: 0, lon: 0 }, // falsy but valid coordinates
            { type: 'node', id: 2, lat: 60.6, lon: 24.6 },
            { type: 'node', id: 9, lat: 60.9, lon: 24.9 },
        ]);
        expect(out).toEqual([{ lat: 0, lng: 0 }]);
    });

    test('a way referencing a node absent from elements is silently skipped', async () => {
        const out = await junctionsFrom([
            { type: 'way', id: 100, nodes: [1, 999] },
            { type: 'way', id: 101, nodes: [1, 999] }, // 999 shared by 2 ways but never defined
            { type: 'node', id: 1, lat: 60.5, lon: 24.5 },
        ]);
        expect(out).toEqual([{ lat: 60.5, lng: 24.5 }]); // no undefined entry for 999
    });

    test('single-node ways can never form a junction', async () => {
        const out = await junctionsFrom([
            { type: 'way', id: 100, nodes: [1] },
            { type: 'way', id: 101, nodes: [2] },
            { type: 'node', id: 1, lat: 60.5, lon: 24.5 },
            { type: 'node', id: 2, lat: 60.6, lon: 24.6 },
        ]);
        expect(out).toEqual([]);
    });

    test('ways with absent/non-array nodes and nodes lacking coords are ignored, no crash', async () => {
        const out = await junctionsFrom([
            { type: 'way', id: 100 }, // nodes absent → skipped
            { type: 'way', id: 98, nodes: 5 }, // truthy non-array: Array.isArray guard must skip it
            { type: 'way', id: 101, nodes: [1, 2] }, //   (else `for (const id of 5)` throws)
            { type: 'way', id: 102, nodes: [1, 2] },
            { type: 'node', id: 1, lat: 60.5, lon: 24.5 },
            { type: 'node', id: 2 }, // missing lat/lon → no coords recorded
        ]);
        expect(out).toEqual([{ lat: 60.5, lng: 24.5 }]); // node 2 shared but coordless → dropped
    });
});

// ── fetchJunctionsFromOverpass — request shape + retry/timeout path ──────────

describe('fetchJunctionsFromOverpass — request + retry/timeout', () => {
    const SAMPLE = (lat: number, lon: number) => [
        { type: 'way', id: 1, nodes: [7, 8] },
        { type: 'way', id: 2, nodes: [7, 9] },
        { type: 'node', id: 7, lat, lon },
    ];

    test('200: returns parsed junctions and POSTs the built query to the LOCAL instance', async () => {
        const fetchMock = installFetch({ local: [okJson({ elements: SAMPLE(60.1, 24.1) })] });
        const p = fetchJunctionsFromOverpass(BBOX, 'default');
        await vi.runAllTimersAsync();
        expect(await p).toEqual([{ lat: 60.1, lng: 24.1 }]);

        const [url, init] = fetchMock.mock.calls[0]!;
        // Local-first: a healthy self-hosted instance takes /junctions — the
        // heaviest of our queries — and the public API is never touched.
        expect(url).toBe(LOCAL_URL);
        expect(urlCalls(fetchMock, FALLBACK_URL)).toBe(0);
        expect(init.method).toBe('POST');
        const headers = init.headers as Record<string, string>;
        expect(headers['Content-Type']).toBe('application/x-www-form-urlencoded');
        const raw = init.body as string;
        expect(raw.startsWith('data=')).toBe(true);
        const decoded = decodeURIComponent(raw);
        expect(decoded).toContain(HIGHWAY_EXCLUDE.default);
        expect(decoded).toContain('(60,24,61,25)');
    });

    test('the winter preset uses the winter highway-exclude list', async () => {
        const fetchMock = installFetch({ local: [okJson({ elements: [] })] });
        const p = fetchJunctionsFromOverpass(BBOX, 'winter');
        await vi.runAllTimersAsync();
        await p;
        const decoded = decodeURIComponent(fetchMock.mock.calls[0]![1].body as string);
        expect(decoded).toContain(HIGHWAY_EXCLUDE.winter);
    });

    test('the identifying User-Agent is sent on public requests', async () => {
        usePublic();
        const fetchMock = installFetch({ fallback: [okJson({ elements: [] })] });
        const p = fetchJunctionsFromOverpass(BBOX, 'default');
        await vi.runAllTimersAsync();
        await p;
        const headers = fetchMock.mock.calls[0]![1].headers as Record<string, string>;
        expect(headers['User-Agent']).toBe('wander-junctions/0.1 (mase@tuta.com)');
    });

    // 429/504 are the public instance's own signals (slot exhaustion, gateway
    // timeout), so these pacing/exhaustion tests run against the fallback. The
    // local equivalents live in overpass-fallback.test.ts.
    test('retries after a 429 and succeeds on the next attempt', async () => {
        usePublic();
        const fetchMock = installFetch({
            fallback: [errStatus(429), okJson({ elements: SAMPLE(60.2, 24.2) })],
            statusBody: '',
        });
        const p = fetchJunctionsFromOverpass(BBOX, 'default');
        await vi.runAllTimersAsync();
        expect(await p).toEqual([{ lat: 60.2, lng: 24.2 }]);
        expect(urlCalls(fetchMock, FALLBACK_URL)).toBe(2);
    });

    test('retries after a 504 and succeeds on the next attempt', async () => {
        usePublic();
        const fetchMock = installFetch({
            fallback: [errStatus(504), okJson({ elements: SAMPLE(60.3, 24.3) })],
            statusBody: '',
        });
        const p = fetchJunctionsFromOverpass(BBOX, 'default');
        await vi.runAllTimersAsync();
        expect(await p).toEqual([{ lat: 60.3, lng: 24.3 }]);
        expect(urlCalls(fetchMock, FALLBACK_URL)).toBe(2);
    });

    // An all-retries-exhausted 429/504 used to throw the status-less
    // 'overpass exhausted' (the 429/504 branch `continue`s, never touching lastErr),
    // so the caller couldn't tell "upstream is rate-limiting us" from any other
    // failure. The terminal error must now preserve the final status.
    test('three consecutive 429s exhaust the 3-attempt cap → throws status-bearing "retries exhausted (http 429)"', async () => {
        usePublic();
        const fetchMock = installFetch({ fallback: [errStatus(429)], statusBody: '' });
        const errP = fetchJunctionsFromOverpass(BBOX, 'default').then(() => null, (e) => e);
        await vi.runAllTimersAsync();
        const err = await errP;
        expect(err).toBeInstanceOf(Error);
        expect((err as Error).message).toBe('overpass retries exhausted (http 429)');
        expect(urlCalls(fetchMock, FALLBACK_URL)).toBe(3);
    });

    test('504 is retryable too → three 504s throw status-bearing "retries exhausted (http 504)"', async () => {
        usePublic();
        const fetchMock = installFetch({ fallback: [errStatus(504)], statusBody: '' });
        const errP = fetchJunctionsFromOverpass(BBOX, 'default').then(() => null, (e) => e);
        await vi.runAllTimersAsync();
        const err = await errP;
        expect((err as Error).message).toBe('overpass retries exhausted (http 504)');
        expect(urlCalls(fetchMock, FALLBACK_URL)).toBe(3);
    });

    // The terminal failure is observable, not swallowed.
    // Pins that the rate-limit status survives all the way to the thrown Error —
    // distinguishable from the generic, status-less exhaustion sentinel.
    test('the exhausted 429 failure is distinguishable, not the generic "overpass exhausted"', async () => {
        usePublic();
        installFetch({ fallback: [errStatus(429)], statusBody: '' });
        const errP = fetchJunctionsFromOverpass(BBOX, 'default').then(() => null, (e) => e);
        await vi.runAllTimersAsync();
        const err = await errP;
        const msg = (err as Error).message;
        expect(msg).toContain('429');           // final upstream status preserved
        expect(msg).toContain('exhausted');      // signals retries were exhausted
        expect(msg).not.toBe('overpass exhausted'); // no longer swallowed
    });

    // Non-transient 4xx (malformed query, etc.) must
    // not burn the retry budget — rethrow on the first response so we skip the
    // status-endpoint probes + back-off sleeps that only help 429/504/5xx.
    test('a 400 fails immediately without retrying (one interpreter call)', async () => {
        usePublic();
        const fetchMock = installFetch({ fallback: [errStatus(400)], statusBody: '' });
        const errP = fetchJunctionsFromOverpass(BBOX, 'default').then(() => null, (e) => e);
        await vi.runAllTimersAsync();
        const err = await errP;
        expect((err as Error).message).toBe('overpass http 400');
        expect(urlCalls(fetchMock, FALLBACK_URL)).toBe(1);
    });

    test('a 403 fails immediately without retrying', async () => {
        const fetchMock = installFetch({ local: [errStatus(403)], statusBody: '' });
        const errP = fetchJunctionsFromOverpass(BBOX, 'default').then(() => null, (e) => e);
        await vi.runAllTimersAsync();
        const err = await errP;
        expect((err as Error).message).toBe('overpass http 403');
        expect(urlCalls(fetchMock)).toBe(1);
    });

    // 5xx other than 504 still get the retry budget (transient upstream). Run on
    // the public target: on local a 5xx additionally trips the latch and moves
    // attempt 2 to the fallback (covered in overpass-fallback.test.ts), which
    // would hide the budget.
    test('a 500 is retried up to the attempt cap', async () => {
        usePublic();
        const fetchMock = installFetch({ fallback: [errStatus(500)], statusBody: '' });
        const errP = fetchJunctionsFromOverpass(BBOX, 'default').then(() => null, (e) => e);
        await vi.runAllTimersAsync();
        const err = await errP;
        expect((err as Error).message).toBe('overpass http 500');
        expect(urlCalls(fetchMock, FALLBACK_URL)).toBe(3);
    });

    test('Content-Length over the cap fails without retrying', async () => {
        const fetchMock = vi.fn(async (url: string) => {
            if (url === STATUS_URL) return new Response('');
            return new Response('{}', {
                status: 200,
                headers: { 'content-length': String(OVERPASS_MAX_BYTES + 1) },
            });
        });
        vi.stubGlobal('fetch', fetchMock);
        const errP = fetchJunctionsFromOverpass(BBOX, 'default').then(() => null, (e) => e);
        await vi.runAllTimersAsync();
        const err = await errP;
        expect(err).toBeInstanceOf(Error);
        expect((err as Error).message).toMatch(/overpass body too large/);
        expect(urlCalls(fetchMock)).toBe(1);
        // An oversized body is our bbox being too big, not local being unhealthy —
        // so it must not cost us five minutes of the local instance.
        expect(isLocalDown()).toBe(false);
    });
});
