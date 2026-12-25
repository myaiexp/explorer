// @vitest-environment node
/**
 * Tests for route-dispatch.js — buildRouteForMode.
 *
 * Loading: route-dispatch.js is a non-module browser script, loaded via
 * helpers/load.js's loadScripts('route-dispatch'); its explicit globalThis
 * assignment exposes buildRouteForMode. The three route builders
 * (buildOneWay / buildJunctionLoop / buildLoop) are resolved from globalThis
 * at call time — exactly as in the browser, where loop-builders.js declares
 * them as window globals — so each test installs fakes on globalThis instead of
 * pulling in real sources (no SCRIPT_DEPS entry for this module).
 */

import { describe, test, expect, beforeAll, beforeEach, vi } from 'vitest';
import { loadScripts } from './helpers/load.js';
import { SPREAD } from './helpers/route-options-stub.js';

beforeAll(() => {
    loadScripts('route-dispatch');
});

let buildOneWay, buildJunctionLoop, buildLoop;

beforeEach(() => {
    buildOneWay = vi.fn(async () => ({ coords: ['oneway'], duration: 1, distance: 10 }));
    buildJunctionLoop = vi.fn(async () => ({
        outbound: { coords: ['jl-out'] },
        return: { coords: ['jl-ret'] },
        overlap: 0.1,
    }));
    buildLoop = vi.fn(async () => ({
        outbound: { coords: ['loop-out'] },
        return: { coords: ['loop-ret'] },
    }));
    globalThis.buildOneWay = buildOneWay;
    globalThis.buildJunctionLoop = buildJunctionLoop;
    globalThis.buildLoop = buildLoop;
});

describe('buildRouteForMode dispatch', () => {
    // ── Branch: one-way ──────────────────────────────────────────────────────
    test('one-way → buildOneWay only, documented shape, message shown', async () => {
        const onProgress = vi.fn();
        const r = await globalThis.buildRouteForMode(60, 24, 61, 25, {
            tripMode: 'one-way', winterMode: false, onProgress,
            buildingMessage: 'Building route…',
        });
        expect(buildOneWay).toHaveBeenCalledTimes(1);
        expect(buildOneWay).toHaveBeenCalledWith(60, 24, 61, 25);
        expect(buildJunctionLoop).not.toHaveBeenCalled();
        expect(buildLoop).not.toHaveBeenCalled();
        expect(r).toEqual({
            outbound: { coords: ['oneway'], duration: 1, distance: 10 },
            return: null,
        });
        expect(onProgress).toHaveBeenCalledWith('Building route…');
    });

    // ── Branch: healthy round trip ───────────────────────────────────────────
    test('healthy round trip → buildJunctionLoop only, with exact arg order', async () => {
        const onProgress = vi.fn();
        const spread = { offsetMult: 0.2, viaTs: [0.25, 0.5, 0.75] };
        const r = await globalThis.buildRouteForMode(60, 24, 61, 25, {
            tripMode: 'round', winterMode: true, maxKm: 12, onProgress,
            buildingMessage: 'Building route…', spread, degraded: false,
        });
        expect(buildJunctionLoop).toHaveBeenCalledTimes(1);
        // signature: (startLat, startLng, destLat, destLng, { maxKm, onProgress, winterMode, spread, avoidBacktracking })
        expect(buildJunctionLoop).toHaveBeenCalledWith(60, 24, 61, 25,
            { maxKm: 12, onProgress, winterMode: true, spread, avoidBacktracking: false });
        expect(buildOneWay).not.toHaveBeenCalled();
        expect(buildLoop).not.toHaveBeenCalled();
        expect(r).toEqual({
            outbound: { coords: ['jl-out'] },
            return: { coords: ['jl-ret'] },
        });
        // the junction loop reports its own progress — must NOT emit the building message
        expect(onProgress).not.toHaveBeenCalledWith('Building route…');
    });

    test('healthy round trip → omitted maxKm and spread are forwarded as undefined', async () => {
        await globalThis.buildRouteForMode(60, 24, 61, 25, {
            tripMode: 'round', winterMode: false, onProgress: vi.fn(),
        });
        expect(buildJunctionLoop).toHaveBeenCalledWith(60, 24, 61, 25,
            { maxKm: undefined, onProgress: expect.any(Function), winterMode: false, spread: undefined, avoidBacktracking: false });
    });

    // tripMode and degraded are the whole signal: winterMode is forwarded to the
    // junction loop but never picks the builder.
    test.each([true, false])('winterMode %s does not change which builder runs', async (winterMode) => {
        await globalThis.buildRouteForMode(60, 24, 61, 25, {
            tripMode: 'one-way', winterMode, onProgress: vi.fn(),
        });
        expect(buildOneWay).toHaveBeenCalledTimes(1);
        expect(buildJunctionLoop).not.toHaveBeenCalled();

        await globalThis.buildRouteForMode(60, 24, 61, 25, {
            tripMode: 'round', winterMode, onProgress: vi.fn(),
        });
        expect(buildJunctionLoop).toHaveBeenCalledTimes(1);
        expect(buildOneWay).toHaveBeenCalledTimes(1);
        expect(buildLoop).not.toHaveBeenCalled();
    });

    test('one-way builds are unaffected by degraded', async () => {
        const r = await globalThis.buildRouteForMode(60, 24, 61, 25, {
            tripMode: 'one-way', winterMode: false, onProgress: vi.fn(),
            buildingMessage: 'Building route…', degraded: true,
        });
        expect(buildOneWay).toHaveBeenCalledTimes(1);
        expect(buildOneWay).toHaveBeenCalledWith(60, 24, 61, 25);
        expect(buildLoop).not.toHaveBeenCalled();
        expect(buildJunctionLoop).not.toHaveBeenCalled();
        expect(r.return).toBeNull();
    });

    // ── buildingMessage gating ───────────────────────────────────────────────
    // share-link.js omits it (through buildAndDisplay, which defaults it to null)
    // and spread-control.js passes null.
    test('no buildingMessage → onProgress not called for one-way / plain loop', async () => {
        const onProgress = vi.fn();
        await globalThis.buildRouteForMode(60, 24, 61, 25, {
            tripMode: 'one-way', onProgress,
        });
        expect(onProgress).not.toHaveBeenCalled();

        onProgress.mockClear();
        await globalThis.buildRouteForMode(60, 24, 61, 25, {
            tripMode: 'round', degraded: true, onProgress,
        });
        expect(buildLoop).toHaveBeenCalledTimes(1);
        expect(onProgress).not.toHaveBeenCalled();
    });
});

describe('degraded round trips never reach the junctions path', () => {
    // buildRouteForDestination short-circuits before findBestLoop while
    // degraded, but spread-control.js and route-restore.js call
    // buildRouteForMode DIRECTLY. A degraded round trip must take the plain
    // loop here too, or a spread reroute during a shelly outage still fires a
    // junctions-cache fetch at the same dead machine.
    test('degraded round trip → buildLoop only, flag forwarded, message shown', async () => {
        const onProgress = vi.fn();
        const spread = { offsetMult: 0.5, viaTs: [0.25, 0.5, 0.75] };
        const r = await globalThis.buildRouteForMode(60, 24, 61, 25, {
            tripMode: 'round', winterMode: false, maxKm: 5, onProgress,
            buildingMessage: 'Building route…', spread, degraded: true,
        });

        expect(buildJunctionLoop).not.toHaveBeenCalled();
        expect(buildOneWay).not.toHaveBeenCalled();
        expect(buildLoop).toHaveBeenCalledTimes(1);
        expect(buildLoop).toHaveBeenCalledWith(60, 24, 61, 25, spread,
            { degraded: true, avoidBacktracking: false });
        expect(r).toEqual({
            outbound: { coords: ['loop-out'] },
            return: { coords: ['loop-ret'] },
        });
        expect(onProgress).toHaveBeenCalledWith('Building route…');
    });
});

describe('avoidBacktracking reaches every loop builder', () => {
    // spread-control.js and route-restore.js spread readRouteBuildOptions
    // straight into buildRouteForMode, so this dispatcher is all that stands
    // between the #avoidBacktracking checkbox and the loop geometry for a spread
    // reroute, a pick-on-map build and a shared-link restore. Every test above
    // expects the default false; these pin the true path on each branch.

    test('healthy round trip → buildJunctionLoop receives it', async () => {
        await globalThis.buildRouteForMode(60, 24, 61, 25, {
            tripMode: 'round', winterMode: false,
            maxKm: 5, spread: SPREAD, avoidBacktracking: true,
        });
        expect(buildJunctionLoop).toHaveBeenCalledWith(60, 24, 61, 25,
            expect.objectContaining({ spread: SPREAD, avoidBacktracking: true }));
        expect(buildLoop).not.toHaveBeenCalled();
    });

    test('degraded round trip → buildLoop receives it alongside degraded', async () => {
        await globalThis.buildRouteForMode(60, 24, 61, 25, {
            tripMode: 'round', winterMode: false,
            maxKm: 5, spread: SPREAD, degraded: true, avoidBacktracking: true,
        });
        expect(buildJunctionLoop).not.toHaveBeenCalled();
        expect(buildLoop).toHaveBeenCalledWith(60, 24, 61, 25, SPREAD,
            { degraded: true, avoidBacktracking: true });
    });

    test('one-way ignores it — there is no envelope to widen', async () => {
        await globalThis.buildRouteForMode(60, 24, 61, 25, {
            tripMode: 'one-way', avoidBacktracking: true,
        });
        expect(buildOneWay).toHaveBeenCalledWith(60, 24, 61, 25);
        expect(buildJunctionLoop).not.toHaveBeenCalled();
        expect(buildLoop).not.toHaveBeenCalled();
    });
});
