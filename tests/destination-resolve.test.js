// @vitest-environment node
/**
 * Tests for destination-resolve.js's candidate pool: resolveCandidatePool and
 * screenCandidatePool.
 */

import { describe, test, expect, vi } from 'vitest';
import { installDestinationResolveSuite } from './helpers/destination-resolve-suite.js';

installDestinationResolveSuite();

// ── resolveCandidatePool ──────────────────────────────────────────────────────

describe('resolveCandidatePool', () => {
    const base = { straightMin: 0.5, straightMax: 2, existingDests: [] };

    test('roads: fetch throws → random fallback with "Overpass unavailable" message', async () => {
        globalThis.fetchRoadsInRadius.mockRejectedValue(new Error('overpass 500'));
        const onProgress = vi.fn();
        const r = await globalThis.resolveCandidatePool(60, 24, {
            ...base, routingStrategy: 'roads', onProgress, winterMode: false });
        expect(onProgress).toHaveBeenCalledWith('Overpass unavailable, using random point…');
        expect(r.destName).toBeNull();
        expect(r.candidatePool).toHaveLength(15);      // RANDOM_POOL_SIZE
        expect(r.dest).toEqual({ lat: 60, lng: 24, random: true });
    });

    test('roads: empty result → random fallback with "No roads found" message', async () => {
        globalThis.fetchRoadsInRadius.mockResolvedValue([]);
        const onProgress = vi.fn();
        const r = await globalThis.resolveCandidatePool(60, 24, {
            ...base, routingStrategy: 'roads', onProgress, winterMode: false });
        expect(onProgress).toHaveBeenCalledWith('No roads found nearby, using random point…');
        expect(r.candidatePool).toHaveLength(15);
    });

    test('roads: success → capPool result, novelty pick, destName null; winterMode forwarded', async () => {
        const roads = [{ lat: 60.1, lng: 24.1 }, { lat: 60.2, lng: 24.2 }];
        globalThis.fetchRoadsInRadius.mockResolvedValue(roads);
        const onProgress = vi.fn();
        const r = await globalThis.resolveCandidatePool(60, 24, {
            ...base, routingStrategy: 'roads', onProgress, winterMode: true });
        // winterMode threads through to the overpass fetcher (was a DOM read before)
        expect(globalThis.fetchRoadsInRadius).toHaveBeenCalledWith(60, 24, 0.5, 2, true);
        expect(r.candidatePool).toBe(roads);
        expect(r.dest).toBe(roads[0]);
        expect(r.destName).toBeNull();
    });

    test('poi: success → dest.name becomes destName; the catalog KEY is sent, not its filter', async () => {
        const pois = [{ lat: 60.1, lng: 24.1, name: 'Central Park' }];
        globalThis.fetchPOIsInRadius.mockResolvedValue(pois);
        const r = await globalThis.resolveCandidatePool(60, 24, {
            ...base, routingStrategy: 'poi', rawLocationType: 'park', onProgress: vi.fn() });
        // The bare key, not an array and never the Overpass filter string —
        // overpass.js wraps a scalar key, and the service resolves keys through
        // its own catalog so a client cannot inject a query.
        expect(globalThis.fetchPOIsInRadius).toHaveBeenCalledWith(60, 24, 0.5, 2, 'park');
        expect(globalThis.fetchPOIsInRadius.mock.calls[0][4]).not.toContain('leisure');
        expect(r.dest).toBe(pois[0]);
        expect(r.destName).toBe('Central Park');
    });

    test('poi: fetch throws → random fallback', async () => {
        globalThis.fetchPOIsInRadius.mockRejectedValue(new Error('boom'));
        const onProgress = vi.fn();
        const r = await globalThis.resolveCandidatePool(60, 24, {
            ...base, routingStrategy: 'poi', rawLocationType: 'park', onProgress });
        expect(onProgress).toHaveBeenCalledWith('Overpass unavailable, using random point…');
        expect(r.candidatePool).toHaveLength(15);
    });

    test('poi: empty result → random fallback with "No matching places found" message', async () => {
        globalThis.fetchPOIsInRadius.mockResolvedValue([]);
        const onProgress = vi.fn();
        const r = await globalThis.resolveCandidatePool(60, 24, {
            ...base, routingStrategy: 'poi', rawLocationType: 'park', onProgress });
        expect(onProgress).toHaveBeenCalledWith('No matching places found nearby, using random point…');
        expect(r.candidatePool).toHaveLength(15);
        expect(r.dest).toBe(r.candidatePool[0]);
    });

    // Stale settings restore a poiType with no matching <option>, so the select
    // value is '' (or a retired key). That must not reach the pool endpoint as
    // an empty or unknown selection — the service 400s on both, and the user
    // would see "Overpass unavailable" for what is really a bad dropdown.
    test.each(['', 'stale_key'])('poi: unknown type %j → random fallback, no pool fetch', async (raw) => {
        globalThis.fetchPOIsInRadius.mockResolvedValue([]);
        const onProgress = vi.fn();
        const r = await globalThis.resolveCandidatePool(60, 24, {
            ...base, routingStrategy: 'poi', rawLocationType: raw, onProgress });
        expect(globalThis.fetchPOIsInRadius).not.toHaveBeenCalled();
        expect(onProgress).toHaveBeenCalledWith('Unknown place type, using random point…');
        expect(onProgress).not.toHaveBeenCalledWith('Overpass unavailable, using random point…');
        expect(r.candidatePool).toHaveLength(15);
        expect(r.destName).toBeNull();
    });

    test('any_poi: the "all" selector is sent, not an expanded catalog, label "any POI"', async () => {
        globalThis.fetchPOIsInRadius.mockResolvedValue([{ lat: 60.1, lng: 24.1, name: 'X' }]);
        const onProgress = vi.fn();
        await globalThis.resolveCandidatePool(60, 24, {
            ...base, routingStrategy: 'any_poi', onProgress });
        expect(onProgress).toHaveBeenCalledWith('Searching for any POI…');
        // 'all' says the same thing as every key in the catalog, in one token,
        // and cannot drift when the two catalogs differ by an entry.
        expect(globalThis.fetchPOIsInRadius).toHaveBeenCalledWith(60, 24, 0.5, 2, 'all');
    });

    test('any: straight random pool, no Overpass fetch', async () => {
        const r = await globalThis.resolveCandidatePool(60, 24, {
            ...base, routingStrategy: 'any', onProgress: vi.fn() });
        expect(globalThis.fetchRoadsInRadius).not.toHaveBeenCalled();
        expect(globalThis.fetchPOIsInRadius).not.toHaveBeenCalled();
        expect(r.candidatePool).toHaveLength(15);
        expect(r.destName).toBeNull();
    });
});

// ── screenCandidatePool ───────────────────────────────────────────────────────

describe('screenCandidatePool', () => {
    const pool = [{ lat: 60.1, lng: 24.1 }, { lat: 60.2, lng: 24.2 }];
    const screenOpts = (over = {}) => ({
        candidatePool: pool, dest: pool[0], destName: 'orig', existingDests: [], onProgress: vi.fn(), ...over,
    });

    test('survivors → pool replaced, fresh novelty pick, waterLocked false', async () => {
        const survivors = [{ lat: 60.3, lng: 24.3, name: 'Reachable' }];
        globalThis.screenCandidates.mockResolvedValue({ survivors, bestRejected: null });
        const r = await globalThis.screenCandidatePool(60, 24, screenOpts());
        expect(r.candidatePool).toBe(survivors);
        expect(r.dest).toBe(survivors[0]);
        expect(r.destName).toBe('Reachable');
        expect(r.waterLocked).toBe(false);
    });

    test('no survivors but bestRejected → waterLocked true, pool is [bestRejected]', async () => {
        const bestRejected = { lat: 60.9, lng: 24.9, name: 'Far' };
        globalThis.screenCandidates.mockResolvedValue({ survivors: [], bestRejected });
        const r = await globalThis.screenCandidatePool(60, 24, screenOpts());
        expect(r.waterLocked).toBe(true);
        expect(r.candidatePool).toEqual([bestRejected]);
        expect(r.dest).toBe(bestRejected);
        expect(r.destName).toBe('Far');
    });

    test('unnamed survivor does not inherit the previous destName', async () => {
        const survivors = [{ lat: 60.3, lng: 24.3 }];
        globalThis.screenCandidates.mockResolvedValue({ survivors, bestRejected: null });
        const r = await globalThis.screenCandidatePool(60, 24, screenOpts());
        expect(r.dest).toBe(survivors[0]);
        expect(r.destName).toBeNull();
        expect(r.waterLocked).toBe(false);
    });

    test('unnamed bestRejected does not inherit the previous destName', async () => {
        globalThis.screenCandidates.mockResolvedValue({ survivors: [], bestRejected: { lat: 60.9, lng: 24.9 } });
        const r = await globalThis.screenCandidatePool(60, 24, screenOpts());
        expect(r.destName).toBeNull();
        expect(r.waterLocked).toBe(true);
    });

    test('screening throws → unscreened pool/dest/destName pass through, waterLocked false, warns', async () => {
        globalThis.screenCandidates.mockRejectedValue(new Error('table 500'));
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const r = await globalThis.screenCandidatePool(60, 24, screenOpts({ dest: pool[1] }));
        expect(r.candidatePool).toBe(pool);
        expect(r.dest).toBe(pool[1]);
        expect(r.destName).toBe('orig');
        expect(r.waterLocked).toBe(false);
        expect(warnSpy).toHaveBeenCalled();
        warnSpy.mockRestore();
    });

    test('no survivors and no bestRejected → passes through unchanged', async () => {
        globalThis.screenCandidates.mockResolvedValue({ survivors: [], bestRejected: null });
        const r = await globalThis.screenCandidatePool(60, 24, screenOpts());
        expect(r.candidatePool).toBe(pool);
        expect(r.dest).toBe(pool[0]);
        expect(r.waterLocked).toBe(false);
    });
});
