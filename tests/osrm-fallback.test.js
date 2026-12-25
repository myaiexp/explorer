// @vitest-environment node
/**
 * Behavioral tests for osrm.js's self-hosted → public OSRM fallback.
 *
 * Context: shelly (self-hosted OSRM-foot at mase.fi/api/osrm-fi) has been
 * offline for days, so every OSRM call was timing out and the app was
 * drawing a straight line instead of a route. osrm.js now falls back to the
 * public FOSSGIS server (routing.openstreetmap.de/routed-foot) when
 * self-hosted is down, but that's a free community service under a ~1
 * req/sec fair-use cap, so every public request is paced through a shared
 * throttle queue.
 *
 * tests/osrm.test.js pins tryRoute/tryNearest/screeningTableFn's parsing, and
 * the loop-builder suites the builders, against a single (self-hosted-only)
 * backend, and only
 * incidentally exercises the "does it latch" split. The fallback suites are
 * the ones that actually distinguish the two backends and drive the fallback
 * itself. This file covers route and nearest: the latch
 * (isSelfHostedDown/resetOsrmFallbackState), when it does and doesn't trip,
 * that both endpoints share it, and the public throttle's pacing.
 */

import { describe, test, expect, vi } from 'vitest';
import { jsonResponse } from './helpers/fetch-stub.js';
import { echoNearest, echoRoute, installOsrmBackendFetch } from './helpers/osrm-fetch.js';
import { installOsrmFallbackSuite, ROUTE_SUFFIX, VIA, NEAREST_SUFFIX } from './helpers/osrm-fallback-suite.js';

installOsrmFallbackSuite();

// ── tryRoute: self-hosted healthy / down / recovering ────────────────────────

describe('OSRM public fallback — route', () => {
    test('uses the self-hosted base while healthy', async () => {
        const fetch = installOsrmBackendFetch({
            selfHosted: (u) => echoRoute(u),
        });
        const out = await globalThis.tryRoute(ROUTE_SUFFIX);
        expect(out).toBeTruthy();
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(String(fetch.mock.calls[0][0])).toBe(`${globalThis.OSRM_FI_BASE}/${ROUTE_SUFFIX}`);
        expect(globalThis.isSelfHostedDown()).toBe(false);
    });

    test('a self-hosted network failure retries the same request on public', async () => {
        const fetch = installOsrmBackendFetch({
            selfHosted: () => { throw new Error('net down'); },
            public: (u) => echoRoute(u),
        });
        const out = await globalThis.tryRoute(ROUTE_SUFFIX);
        expect(out).toBeTruthy();
        expect(fetch).toHaveBeenCalledTimes(2);
        expect(String(fetch.mock.calls[0][0])).toBe(`${globalThis.OSRM_FI_BASE}/${ROUTE_SUFFIX}`);
        expect(String(fetch.mock.calls[1][0])).toBe(`${globalThis.OSRM_PUBLIC_BASE}/${ROUTE_SUFFIX}`);
        expect(globalThis.isSelfHostedDown()).toBe(true);
    });

    test('a 502 from self-hosted also falls through to public', async () => {
        const fetch = installOsrmBackendFetch({
            selfHosted: () => jsonResponse({}, { status: 502 }),
            public: (u) => echoRoute(u),
        });
        const out = await globalThis.tryRoute(ROUTE_SUFFIX);
        expect(out).toBeTruthy();
        expect(fetch).toHaveBeenCalledTimes(2);
        expect(globalThis.isSelfHostedDown()).toBe(true);
    });

    test('a 200 with no routes returns null, does NOT latch, and never asks public', async () => {
        const fetch = installOsrmBackendFetch({
            selfHosted: () => jsonResponse({ routes: [] }),
        });
        await expect(globalThis.tryRoute(ROUTE_SUFFIX)).resolves.toBeNull();
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(globalThis.isSelfHostedDown()).toBe(false);
    });

    test('a 200 with empty route geometry returns null, does NOT latch, and never asks public', async () => {
        const fetch = installOsrmBackendFetch({
            selfHosted: () => jsonResponse({ routes: [{ geometry: { coordinates: [] }, duration: 1, distance: 1 }] }),
        });
        await expect(globalThis.tryRoute(ROUTE_SUFFIX)).resolves.toBeNull();
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(globalThis.isSelfHostedDown()).toBe(false);
    });

    test('while latched, self-hosted is not retried at all', async () => {
        // Fake timers: the second call is public-only and has to wait out
        // the first call's PUBLIC_MIN_GAP_MS — advance past that instead of
        // burning real wall-clock time on it.
        vi.useFakeTimers();
        installOsrmBackendFetch({
            selfHosted: () => { throw new Error('net down'); },
            public: (u) => echoRoute(u),
        });
        await globalThis.tryRoute(ROUTE_SUFFIX);
        expect(globalThis.isSelfHostedDown()).toBe(true);

        const fetch = installOsrmBackendFetch({
            public: (u) => echoRoute(u),
        });
        const p2 = globalThis.tryRoute(ROUTE_SUFFIX);
        await vi.advanceTimersByTimeAsync(globalThis.PUBLIC_MIN_GAP_MS);
        const out = await p2;
        expect(out).toBeTruthy();
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(String(fetch.mock.calls[0][0])).toBe(`${globalThis.OSRM_PUBLIC_BASE}/${ROUTE_SUFFIX}`);
    });

    test('the latch expires so a recovered backend is used again', async () => {
        vi.useFakeTimers();

        installOsrmBackendFetch({
            selfHosted: () => { throw new Error('net down'); },
            public: (u) => echoRoute(u),
        });
        await globalThis.tryRoute(ROUTE_SUFFIX);
        expect(globalThis.isSelfHostedDown()).toBe(true);

        await vi.advanceTimersByTimeAsync(globalThis.SELF_HOSTED_RETRY_MS - 1000);
        expect(globalThis.isSelfHostedDown()).toBe(true); // not yet expired

        await vi.advanceTimersByTimeAsync(1000 + 1);
        expect(globalThis.isSelfHostedDown()).toBe(false); // expired — next call re-probes

        const fetch = installOsrmBackendFetch({
            selfHosted: (u) => echoRoute(u),
        });
        const out = await globalThis.tryRoute(ROUTE_SUFFIX);
        expect(out).toBeTruthy();
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(String(fetch.mock.calls[0][0])).toBe(`${globalThis.OSRM_FI_BASE}/${ROUTE_SUFFIX}`);
    });

    test('consecutive public requests are at least PUBLIC_MIN_GAP_MS apart', async () => {
        vi.useFakeTimers();
        const timestamps = [];
        installOsrmBackendFetch({
            selfHosted: () => { throw new Error('down'); },
            public: (u) => { timestamps.push(Date.now()); return echoRoute(u); },
        });

        // First call: trips the latch, then makes the first-ever public
        // request — nothing queued ahead of it, so no wait.
        await globalThis.tryRoute(ROUTE_SUFFIX);
        expect(globalThis.isSelfHostedDown()).toBe(true);

        // Second call: latched already, so it's public-only — but it must
        // wait out the gap since the first public request.
        const p2 = globalThis.tryRoute(ROUTE_SUFFIX);
        await vi.advanceTimersByTimeAsync(globalThis.PUBLIC_MIN_GAP_MS);
        await p2;

        expect(timestamps).toHaveLength(2);
        expect(timestamps[1] - timestamps[0]).toBeGreaterThanOrEqual(globalThis.PUBLIC_MIN_GAP_MS);
    });

    test('resetOsrmFallbackState also clears the throttle — a fresh public call after reset does not wait', async () => {
        vi.useFakeTimers();
        installOsrmBackendFetch({
            selfHosted: () => { throw new Error('down'); },
            public: (u) => echoRoute(u),
        });
        await globalThis.tryRoute(ROUTE_SUFFIX); // sets lastPublicRequestAt

        globalThis.resetOsrmFallbackState();
        expect(globalThis.isSelfHostedDown()).toBe(false);

        // Re-latch and issue another public call immediately — if the
        // throttle queue/lastPublicRequestAt survived the reset, this would
        // hang waiting on a fake timer we never advance.
        const fetch = installOsrmBackendFetch({
            selfHosted: () => { throw new Error('down'); },
            public: (u) => echoRoute(u),
        });
        await expect(globalThis.tryRoute(ROUTE_SUFFIX)).resolves.toBeTruthy();
        expect(fetch).toHaveBeenCalledTimes(2); // self-hosted + public, no extra wait needed
    });
});

// ── tryNearest / snapToRoad ──────────────────────────────────────────────────

describe('OSRM public fallback — nearest', () => {
    test('snapToRoad falls back to public nearest', async () => {
        const fetch = installOsrmBackendFetch({
            selfHosted: () => { throw new Error('down'); },
            public: (u) => echoNearest(u),
        });
        const out = await globalThis.snapToRoad(VIA, 0.5);
        expect(out).toEqual(VIA); // echoNearest echoes the query point back, well within radius
        expect(fetch).toHaveBeenCalledTimes(2);
        expect(String(fetch.mock.calls[0][0])).toBe(`${globalThis.OSRM_FI_NEAREST}/${NEAREST_SUFFIX}`);
        expect(String(fetch.mock.calls[1][0])).toBe(`${globalThis.OSRM_PUBLIC_NEAREST}/${NEAREST_SUFFIX}`);
        expect(globalThis.isSelfHostedDown()).toBe(true);
    });

    test('a self-hosted 200 with no waypoints returns null, does NOT latch, and never asks public', async () => {
        const fetch = installOsrmBackendFetch({
            selfHosted: () => jsonResponse({ waypoints: [] }),
        });
        const out = await globalThis.snapToRoad(VIA, 0.5);
        expect(out).toBe(VIA); // snapToRoad's own null-handling: keep the original via
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(globalThis.isSelfHostedDown()).toBe(false);
    });

    test('while latched, a nearest call goes straight to public', async () => {
        vi.useFakeTimers();
        installOsrmBackendFetch({
            selfHosted: () => jsonResponse({}, { status: 500 }),
            public: (u) => echoNearest(u),
        });
        await globalThis.tryNearest(NEAREST_SUFFIX);
        expect(globalThis.isSelfHostedDown()).toBe(true);

        const fetch = installOsrmBackendFetch({ public: (u) => echoNearest(u) });
        const p2 = globalThis.tryNearest(NEAREST_SUFFIX);
        await vi.advanceTimersByTimeAsync(globalThis.PUBLIC_MIN_GAP_MS);
        await p2;
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(String(fetch.mock.calls[0][0])).toBe(`${globalThis.OSRM_PUBLIC_NEAREST}/${NEAREST_SUFFIX}`);
    });
});

// ── The latch is shared across endpoints ─────────────────────────────────────

describe('the self-hosted-down latch is shared across route/nearest/table', () => {
    test('a route failure also routes a later nearest call straight to public', async () => {
        vi.useFakeTimers();
        installOsrmBackendFetch({
            selfHosted: () => { throw new Error('down'); },
            public: (u) => echoRoute(u),
        });
        await globalThis.tryRoute(ROUTE_SUFFIX);
        expect(globalThis.isSelfHostedDown()).toBe(true);

        const fetch = installOsrmBackendFetch({ public: (u) => echoNearest(u) });
        const p2 = globalThis.tryNearest(NEAREST_SUFFIX);
        await vi.advanceTimersByTimeAsync(globalThis.PUBLIC_MIN_GAP_MS);
        await p2;
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(String(fetch.mock.calls[0][0])).toBe(`${globalThis.OSRM_PUBLIC_NEAREST}/${NEAREST_SUFFIX}`);
    });
});
