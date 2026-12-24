// @vitest-environment node
/**
 * Behavioral tests for loop-builders.js's buildJunctionLoop — both chiralities,
 * the junction snap, both buildLoop fallbacks and avoidBacktracking forwarding —
 * over a fetch stub keyed on the OSRM endpoint kind. corridor-junctions.test.js
 * pins the junctions-cache URL it fetches.
 */
import { describe, test, expect, vi } from 'vitest';
import { jsonResponse } from './helpers/fetch-stub.js';
import { parseRouteWaypoints, echoNearest, echoRoute, installOsrmKindFetch } from './helpers/osrm-fetch.js';
import { installLoopBuilderSuite, START, DEST, SPREAD, routeUrls, LOOP_OPTS } from './helpers/loop-builders-suite.js';

installLoopBuilderSuite();

// ── buildJunctionLoop ────────────────────────────────────────────────────────

describe('buildJunctionLoop', () => {
    const POOL = [{ lat: 60.05, lng: 24.05 }];

    test('Overpass throw → buildLoop with overlap null', async () => {
        const fetch = installOsrmKindFetch({
            junctions: () => jsonResponse({}, { status: 503 }),
        });
        const out = await globalThis.buildJunctionLoop(
            START.lat, START.lng, DEST.lat, DEST.lng, LOOP_OPTS(),
        );
        expect(out.overlap).toBeNull();
        expect(out.outbound).toBeTruthy();
        expect(out.return).toBeTruthy();
        // Fallback is envelope-snap: nearest was called after the junction fetch failed.
        expect(fetch.mock.calls.some(([url]) => String(url).includes('/nearest/'))).toBe(true);
        expect(fetch.mock.calls.some(([url]) => String(url).includes('/junctions'))).toBe(true);
    });

    // With the public fallback, a self-hosted /route failure no longer just
    // returns null — tryRoute also retries on public within the same call, and
    // the shared self-hosted-down latch then routes buildLoop's own snap +
    // route calls straight to public too. So "both chiralities fail" is now
    // pinned by taking BOTH backends down for /route (self-hosted and public
    // both 500), which also fails buildLoop's fallback attempt.
    // Uses fake timers because the many resulting public-fallback calls are
    // throttled PUBLIC_MIN_GAP_MS apart, which would otherwise make this test
    // take several real seconds.
    test('both chiralities fail on self-hosted AND public → buildLoop also fails, both legs null', async () => {
        vi.useFakeTimers();
        try {
            installOsrmKindFetch({
                junctions: () => jsonResponse({ junctions: POOL }),
                route: () => jsonResponse({}, { status: 500 }),
            });
            const promise = globalThis.buildJunctionLoop(
                START.lat, START.lng, DEST.lat, DEST.lng, LOOP_OPTS(),
            );
            await vi.advanceTimersByTimeAsync(30000);
            const out = await promise;
            expect(out.overlap).toBeNull();
            expect(out.outbound).toBeNull();
            expect(out.return).toBeNull();
        } finally {
            vi.useRealTimers();
        }
    });

    test('a junction pool returns a picked chirality without any nearest snap', async () => {
        const fetch = installOsrmKindFetch({
            junctions: () => jsonResponse({ junctions: POOL }),
        });
        const out = await globalThis.buildJunctionLoop(
            START.lat, START.lng, DEST.lat, DEST.lng,
            LOOP_OPTS(),
        );
        expect(fetch.mock.calls.some(([url]) => String(url).includes('/nearest/'))).toBe(false);
        expect(out.outbound).toBeTruthy();
        expect(out.return).toBeTruthy();
        expect(typeof out.overlap).toBe('number');
        expect(routeUrls(fetch)).toHaveLength(4);
    });

    test('each chirality routes through the junctions its vias snap to', async () => {
        const { A, B, rightVias, leftVias } = globalThis.loopVias(
            START.lat, START.lng, DEST.lat, DEST.lng, SPREAD(),
        );
        // ~55 m off one via per side; the other four vias have no junction in range.
        const nearVia = (via) => ({ lat: via.lat + 0.0005, lng: via.lng });
        const right = [nearVia(rightVias[0]), rightVias[1], rightVias[2]];
        const left = [leftVias[0], leftVias[1], nearVia(leftVias[2])];
        const fetch = installOsrmKindFetch({
            junctions: () => jsonResponse({ junctions: [right[0], left[2]] }),
        });
        await globalThis.buildJunctionLoop(
            START.lat, START.lng, DEST.lat, DEST.lng, LOOP_OPTS(),
        );
        // The four requests run in parallel, so their order is not part of the contract.
        const routed = routeUrls(fetch).map(parseRouteWaypoints);
        expect(routed).toHaveLength(4);
        expect(routed).toContainEqual([A, ...right, B]);
        expect(routed).toContainEqual([B, ...left.slice().reverse(), A]);
        expect(routed).toContainEqual([A, ...left, B]);
        expect(routed).toContainEqual([B, ...right.slice().reverse(), A]);
    });

    test('omitting onProgress takes the junction path, not the Overpass fallback', async () => {
        const fetch = installOsrmKindFetch({
            junctions: () => jsonResponse({ junctions: POOL }),
        });
        const out = await globalThis.buildJunctionLoop(
            START.lat, START.lng, DEST.lat, DEST.lng,
            { maxKm: 7, spread: SPREAD() },
        );
        // A TypeError from an unguarded onProgress would land in the Overpass
        // catch and silently degrade to envelope-snap (nearest). Junction path
        // never calls nearest.
        expect(typeof out.overlap).toBe('number');
        expect(fetch.mock.calls.some(([url]) => String(url).includes('/nearest/'))).toBe(false);
    });

    test("emits 'Searching for junctions…' once, from the fetch, not also from the builder", async () => {
        const onProgress = vi.fn();
        installOsrmKindFetch({
            junctions: () => jsonResponse({ junctions: POOL }),
        });
        await globalThis.buildJunctionLoop(
            START.lat, START.lng, DEST.lat, DEST.lng,
            { maxKm: 7, onProgress, spread: SPREAD() },
        );
        expect(onProgress.mock.calls.filter(([msg]) => msg === 'Searching for junctions…')).toHaveLength(1);
        expect(onProgress).toHaveBeenCalledWith('Building both chiralities…');
    });

    // buildJunctionLoop shapes the loop at three sites — its own loopVias call
    // and both buildLoop fallbacks. A flag dropped at any one of them hands the
    // user the legacy geometry the toggle exists to replace, so each is pinned
    // by the vias that reach OSRM.
    describe('avoidBacktracking', () => {
        const WIDE = () => globalThis.loopVias(
            START.lat, START.lng, DEST.lat, DEST.lng, SPREAD(), { avoidBacktracking: true },
        );
        const OPTS = () => ({ ...LOOP_OPTS(), avoidBacktracking: true });
        const routed = (fetch) => routeUrls(fetch).map(parseRouteWaypoints);

        test('the junction path starts from the widened vias', async () => {
            // The stub's default empty pool snaps nothing, so each via reaches /route as loopVias made it.
            const { A, B, rightVias, leftVias } = WIDE();
            const fetch = installOsrmKindFetch();
            await globalThis.buildJunctionLoop(
                START.lat, START.lng, DEST.lat, DEST.lng, OPTS(),
            );
            expect(routed(fetch)).toContainEqual([A, ...rightVias, B]);
            expect(routed(fetch)).toContainEqual([B, ...leftVias.slice().reverse(), A]);
        });

        test('the Overpass-failure fallback builds the widened loop', async () => {
            const { A, B, rightVias, leftVias } = WIDE();
            const fetch = installOsrmKindFetch({
                junctions: () => jsonResponse({}, { status: 503 }),
            });
            const out = await globalThis.buildJunctionLoop(
                START.lat, START.lng, DEST.lat, DEST.lng, OPTS(),
            );
            expect(out.overlap).toBeNull();
            // echoNearest snaps every via onto itself.
            expect(routed(fetch)).toEqual([
                [A, ...rightVias, B],
                [B, ...leftVias.slice().reverse(), A],
            ]);
        });

        test('the both-chiralities-failed fallback builds the widened loop', async () => {
            // osrm-routed answers "no path" with HTTP 400 { code: 'NoRoute' }.
            // That is the engine, not an outage: it must fail the chirality
            // without latching, so the fallback's own calls stay on the
            // stubbed self-hosted backend.
            const { A, B, rightVias, leftVias } = WIDE();
            let routeCalls = 0;
            const fetch = installOsrmKindFetch({
                route: (url) => (++routeCalls <= 4
                    ? jsonResponse({ code: 'NoRoute', routes: [] }, { status: 400 })
                    : echoRoute(url)),
            });
            const out = await globalThis.buildJunctionLoop(
                START.lat, START.lng, DEST.lat, DEST.lng, OPTS(),
            );
            expect(out.overlap).toBeNull();
            expect(out.outbound).toBeTruthy();
            expect(globalThis.isSelfHostedDown()).toBe(false);
            expect(routed(fetch).slice(4)).toEqual([
                [A, ...rightVias, B],
                [B, ...leftVias.slice().reverse(), A],
            ]);
        });
    });
});
