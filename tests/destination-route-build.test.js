// @vitest-environment node
/**
 * Tests for destination-resolve.js's buildRouteForDestination — which builder a
 * trip mode and the degraded flag dispatch to.
 */

import { describe, test, expect, vi } from 'vitest';
import { SPREAD } from './helpers/route-options-stub.js';
import { installDestinationResolveSuite, usable } from './helpers/destination-resolve-suite.js';

installDestinationResolveSuite();

// ── buildRouteForDestination ──────────────────────────────────────────────────

describe('buildRouteForDestination', () => {
    const dest = { lat: 61, lng: 25, name: 'Dest' };
    // A healthy round trip to `dest`; each test names only what it varies.
    const buildOpts = (over = {}) => ({
        candidatePool: [dest], dest, destName: 'Dest', existingDests: [],
        maxKm: 5, tripMode: 'round', spread: SPREAD, winterMode: false, onProgress: vi.fn(), ...over,
    });

    test('round-trip → findBestLoop path, returns the substituted best loop', async () => {
        const better = { lat: 62, lng: 26, name: 'Better' };
        globalThis.buildJunctionLoop.mockResolvedValue(usable(0.1));
        const built = await globalThis.buildRouteForDestination(60, 24, buildOpts({ candidatePool: [better] }));
        expect(globalThis.buildRouteForMode).not.toHaveBeenCalled();
        expect(built.dest).toBe(better);
        expect(built.destName).toBe('Better');
        expect(built.overlap).toBe(0.1);
        expect(built.outbound).toEqual({ coords: ['o'] });
    });

    test('round-trip with nothing built → undefined legs, null overlap', async () => {
        const built = await globalThis.buildRouteForDestination(60, 24, buildOpts({ candidatePool: [] }));
        expect(built.dest).toBe(dest);
        expect(built.outbound).toBeUndefined();
        expect(built.return).toBeUndefined();
        expect(built.overlap).toBeNull();
    });

    // one-way builds never take the junction-retry loop. They dispatch through
    // buildRouteForMode, where tripMode is the whole signal.
    test('one-way dispatches through buildRouteForMode with winterMode off and null overlap', async () => {
        globalThis.buildRouteForMode.mockResolvedValue({ outbound: { coords: ['ow'] }, return: null });
        const built = await globalThis.buildRouteForDestination(60, 24, buildOpts({
            tripMode: 'one-way', winterMode: true }));
        expect(globalThis.buildJunctionLoop).not.toHaveBeenCalled();
        const opts = globalThis.buildRouteForMode.mock.calls[0][4];
        expect(opts).toEqual(expect.objectContaining({ tripMode: 'one-way', winterMode: false }));
        expect(built.dest).toBe(dest);
        expect(built.outbound).toEqual({ coords: ['ow'] });
        expect(built.overlap).toBeNull();
    });

    // ── degraded (Layer 2 pipeline reduction) ────────────────────────────────

    test('a degraded round trip dispatches through buildRouteForMode and skips the junction loop', async () => {
        globalThis.buildRouteForMode.mockResolvedValue({
            outbound: { coords: ['lo'] }, return: { coords: ['lr'] } });
        const built = await globalThis.buildRouteForDestination(60, 24, buildOpts({ degraded: true }));
        expect(globalThis.buildJunctionLoop).not.toHaveBeenCalled();
        const opts = globalThis.buildRouteForMode.mock.calls[0][4];
        expect(opts).toEqual(expect.objectContaining({ tripMode: 'round', degraded: true }));
        expect(built.outbound).toEqual({ coords: ['lo'] });
        expect(built.return).toEqual({ coords: ['lr'] });
    });

    // destination-resolve.js keeps the wider envelope on the degraded path — it
    // costs no extra request, and a rough public-OSRM loop is where retracing
    // hurts most. Every other degraded test leaves the flag at its default.
    test('a degraded round trip forwards avoidBacktracking', async () => {
        globalThis.buildRouteForMode.mockResolvedValue({
            outbound: { coords: ['lo'] }, return: { coords: ['lr'] } });
        await globalThis.buildRouteForDestination(60, 24, buildOpts({ degraded: true, avoidBacktracking: true }));
        expect(globalThis.buildRouteForMode).toHaveBeenCalledWith(60, 24, 61, 25, expect.objectContaining({
            degraded: true, avoidBacktracking: true }));
    });

    test('a healthy round trip forwards avoidBacktracking through findBestLoop', async () => {
        globalThis.buildJunctionLoop.mockResolvedValue({
            outbound: { coords: ['o'], distance: 2500 }, return: { coords: ['r'], distance: 2500 },
            overlap: 0.1,
        });
        await globalThis.buildRouteForDestination(60, 24, buildOpts({ avoidBacktracking: true }));
        expect(globalThis.buildJunctionLoop.mock.calls[0][4].avoidBacktracking).toBe(true);
    });

    test('degraded never enters findBestLoop (one build attempt for a 3-candidate pool)', async () => {
        const pool = [
            { lat: 1, lng: 1, name: 'a' },
            { lat: 2, lng: 2, name: 'b' },
            { lat: 3, lng: 3, name: 'c' },
        ];
        globalThis.buildRouteForMode.mockResolvedValue({
            outbound: { coords: ['lo'] }, return: { coords: ['lr'] } });
        await globalThis.buildRouteForDestination(60, 24, buildOpts({
            candidatePool: pool, dest: pool[0], destName: 'a', degraded: true }));
        // findBestLoop would call buildJunctionLoop up to MAX_RETRY_ATTEMPTS (3)
        // times for this pool; degraded must never enter that loop at all.
        expect(globalThis.buildJunctionLoop).not.toHaveBeenCalled();
        expect(globalThis.buildRouteForMode).toHaveBeenCalledTimes(1);
    });

    test('degraded: false on a round trip takes the findBestLoop path', async () => {
        globalThis.buildJunctionLoop.mockResolvedValue(usable(0.1));
        const built = await globalThis.buildRouteForDestination(60, 24, buildOpts({ degraded: false }));
        expect(globalThis.buildJunctionLoop).toHaveBeenCalledTimes(1);
        expect(globalThis.buildRouteForMode).not.toHaveBeenCalled();
        expect(built.overlap).toBe(0.1);
    });

    test('one-way builds are unaffected by degraded', async () => {
        globalThis.buildRouteForMode.mockResolvedValue({ outbound: { coords: ['ow'] }, return: null });
        const built = await globalThis.buildRouteForDestination(60, 24, buildOpts({
            tripMode: 'one-way', winterMode: true, degraded: true }));
        expect(globalThis.buildJunctionLoop).not.toHaveBeenCalled();
        const opts = globalThis.buildRouteForMode.mock.calls[0][4];
        expect(opts).toEqual(expect.objectContaining({
            tripMode: 'one-way', winterMode: false, degraded: true }));
        expect(built.outbound).toEqual({ coords: ['ow'] });
    });
});
