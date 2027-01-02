// @vitest-environment node
// Tests for getJunctionsAnchored in junctions-cache/src/cache.ts — the wide fetch, start-key dedup and corridors past the budget box.

import { describe, test, expect, vi } from 'vitest';
import { wideBboxFromStart } from '../src/cache.js';
import type { Bbox } from '../src/overpass.js';
import { installIsolatedLifecycle, tmpCacheFile } from './helpers/isolated-app.js';
import { CLIENT, loadFresh } from './helpers/cache-fixtures.js';

// Mock the Overpass boundary so these tests are deterministic and never hit the
// network. Mock log to keep test output clean.
vi.mock('../src/overpass.js', async importOriginal => ({
    ...(await importOriginal<typeof import('../src/overpass.js')>()),
    fetchJunctionsFromOverpass: vi.fn(),
}));
vi.mock('../src/log.js', () => ({ log: vi.fn(), getRecentLogs: vi.fn() }));

// No fake timers in the lifecycle: the tests that need them opt in. Cleanup drops
// the tuning env (read once at import) and the temp dirs.

installIsolatedLifecycle();

// ── getJunctionsAnchored — wide fetch, filterToBbox, start-key dedup/quantize ─

describe('getJunctionsAnchored', () => {
    const WIDE_SET = [
        { lat: 60.0, lng: 24.0 }, // inside `requested`
        { lat: 60.5, lng: 24.5 }, // inside `requested`
        { lat: 62.0, lng: 24.0 }, // lat above requested.maxLat → filtered out
        { lat: 60.0, lng: 28.0 }, // lng above requested.maxLng → filtered out
    ];
    const start = { startLat: 60.2, startLng: 24.5, maxKm: 50 };
    const requested: Bbox = { minLat: 59.8, minLng: 23.7, maxLat: 60.6, maxLng: 25.3 }; // inside start ± 50 km

    test('miss fetches the wide bbox, stores all, returns only the requested window', async () => {
        vi.useFakeTimers();
        const { cache, junctionsMock } = await loadFresh(tmpCacheFile());
        junctionsMock.mockResolvedValue(WIDE_SET);

        const r = await cache.getJunctionsAnchored(CLIENT, start, 'default', requested);

        expect(r.cache).toBe('miss');
        expect(r.total).toBe(4);                                   // full stored set
        expect(r.points).toEqual([{ lat: 60.0, lng: 24.0 }, { lat: 60.5, lng: 24.5 }]);
        expect(junctionsMock).toHaveBeenCalledTimes(1);
        // The fetch is issued against wideBboxFromStart(start), not `requested`.
        expect(junctionsMock).toHaveBeenCalledWith(wideBboxFromStart(start), 'default');
    });

    test('a near-identical start hits the cache and re-filters to a narrower window', async () => {
        vi.useFakeTimers();
        const { cache, junctionsMock } = await loadFresh(tmpCacheFile());
        junctionsMock.mockResolvedValue(WIDE_SET);

        await cache.getJunctionsAnchored(CLIENT, start, 'default', requested);
        // 60.2004→"60.200", 24.4996→"24.500", ceil(49.7)=50 → same start key.
        const start2 = { startLat: 60.2004, startLng: 24.4996, maxKm: 49.7 };
        const narrow: Bbox = { minLat: 60.4, minLng: 24.4, maxLat: 60.6, maxLng: 24.6 };
        const r = await cache.getJunctionsAnchored(CLIENT, start2, 'default', narrow);

        expect(r.cache).toBe('hit');
        expect(junctionsMock).toHaveBeenCalledTimes(1);                // no second fetch
        expect(r.total).toBe(4);
        expect(r.points).toEqual([{ lat: 60.5, lng: 24.5 }]);   // only this one in `narrow`
    });

    test('two concurrent anchored requests for the same start share one fetch', async () => {
        vi.useFakeTimers();
        const { cache, junctionsMock } = await loadFresh(tmpCacheFile());
        let resolveFetch: (v: { lat: number; lng: number }[]) => void = () => {};
        junctionsMock.mockReturnValue(new Promise(r => { resolveFetch = r; }));

        const p1 = cache.getJunctionsAnchored(CLIENT, start, 'default', requested);
        const p2 = cache.getJunctionsAnchored(CLIENT, start, 'default', requested);
        expect(junctionsMock).toHaveBeenCalledTimes(1);

        resolveFetch(WIDE_SET);
        const [r1, r2] = await Promise.all([p1, p2]);

        expect(junctionsMock).toHaveBeenCalledTimes(1);
        expect(r1.cache).toBe('miss');
        expect(r2).toEqual({
            cache: 'coalesced',
            points: [{ lat: 60.0, lng: 24.0 }, { lat: 60.5, lng: 24.5 }],
            total: 4,
            overpassMs: expect.any(Number),
        });
    });
});

// ── getJunctionsAnchored — a corridor that leaves the budget box ─────────────
//
// A pick-on-map destination, or a reroute after max distance was lowered, can
// reach past the budget. The roads out there are needed, but the box that would
// reach them from start grows with the square of the distance.

describe('getJunctionsAnchored past the budget box', () => {
    const start = { startLat: 60.17, startLng: 24.94, maxKm: 5 };
    // North-east of start, its far corner about 8 km away on both axes.
    const corridor: Bbox = { minLat: 60.16123, minLng: 24.92345, maxLat: 60.24234, maxLng: 25.08456 };
    const NEAR = { lat: 60.18, lng: 24.95 };
    const FAR = { lat: 60.24, lng: 25.08 };
    const OUTSIDE = { lat: 60.15, lng: 24.90 };

    test('fetches the corridor alone, not a box widened around start', async () => {
        vi.useFakeTimers();
        const { cache, junctionsMock } = await loadFresh(tmpCacheFile());
        junctionsMock.mockResolvedValue([NEAR, FAR]);

        const r = await cache.getJunctionsAnchored(CLIENT, start, 'winter', corridor);

        expect(r).toMatchObject({ cache: 'miss', points: [NEAR, FAR] });
        expect(junctionsMock).toHaveBeenCalledTimes(1);
        // Rounded outward to 3 decimals: covers the corridor, and the cache
        // snapshot holds no edge from which a precise start could be derived.
        expect(junctionsMock).toHaveBeenCalledWith(
            { minLat: 60.161, minLng: 24.923, maxLat: 60.243, maxLng: 25.085 }, 'winter');
    });

    // Inside the box on every side; each case moves one edge out of it.
    const inside: Bbox = { minLat: 60.16, minLng: 24.93, maxLat: 60.18, maxLng: 24.95 };
    test.each([
        ['south', { ...inside, minLat: 60.1 }],
        ['west', { ...inside, minLng: 24.8 }],
        ['north', { ...inside, maxLat: 60.25 }],
        ['east', { ...inside, maxLng: 25.1 }],
    ])('one edge past the box (%s) is enough to leave it', async (_edge, requested: Bbox) => {
        vi.useFakeTimers();
        const { cache, junctionsMock } = await loadFresh(tmpCacheFile());
        junctionsMock.mockResolvedValue([]);
        await cache.getJunctionsAnchored(CLIENT, start, 'default', requested);
        const fetched = junctionsMock.mock.calls[0]![0] as Bbox;
        expect(fetched).not.toEqual(wideBboxFromStart(start));
        expect(fetched.minLat).toBeLessThanOrEqual(requested.minLat);
        expect(fetched.minLng).toBeLessThanOrEqual(requested.minLng);
        expect(fetched.maxLat).toBeGreaterThanOrEqual(requested.maxLat);
        expect(fetched.maxLng).toBeGreaterThanOrEqual(requested.maxLng);
    });

    test('the same corridor again is a cache hit, another road preset is not', async () => {
        vi.useFakeTimers();
        const { cache, junctionsMock } = await loadFresh(tmpCacheFile());
        junctionsMock.mockResolvedValue([NEAR, FAR]);
        await cache.getJunctionsAnchored(CLIENT, start, 'default', corridor);
        expect((await cache.getJunctionsAnchored(CLIENT, start, 'default', corridor)).cache).toBe('hit');
        expect((await cache.getJunctionsAnchored(CLIENT, start, 'winter', corridor)).cache).toBe('miss');
    });

    test.each(['tooLarge', 'incomplete'] as const)(
        'a corridor Overpass cannot answer (%s) falls back to the roads inside the budget', async kind => {
            vi.useFakeTimers();
            const fresh = await loadFresh(tmpCacheFile());
            const { cache, junctionsMock } = fresh;
            junctionsMock.mockRejectedValueOnce(fresh[kind]()).mockResolvedValueOnce([NEAR, OUTSIDE]);

            const r = await cache.getJunctionsAnchored(CLIENT, start, 'default', corridor);

            expect(r).toMatchObject({ points: [NEAR], total: 2 });
            expect(junctionsMock).toHaveBeenCalledTimes(2);
            expect(junctionsMock).toHaveBeenLastCalledWith(wideBboxFromStart(start), 'default');
        });

    test('a corridor too big for one answer does not mark the budget box as too big', async () => {
        vi.useFakeTimers();
        const fresh = await loadFresh(tmpCacheFile());
        const { cache, junctionsMock } = fresh;
        junctionsMock.mockRejectedValueOnce(fresh.tooLarge()).mockResolvedValueOnce([NEAR]);
        await cache.getJunctionsAnchored(CLIENT, start, 'default', corridor);

        // Marked, the box just fetched would be passed over for an hour.
        const inside = { minLat: 60.175, minLng: 24.945, maxLat: 60.185, maxLng: 24.955 };
        const again = await cache.getJunctionsAnchored(CLIENT, start, 'default', inside);
        expect(again).toMatchObject({ cache: 'hit', points: [NEAR] });
        expect(junctionsMock).toHaveBeenCalledTimes(2);
    });

    test('any other failure is reported, not retried on the budget box', async () => {
        vi.useFakeTimers();
        const { cache, junctionsMock } = await loadFresh(tmpCacheFile());
        junctionsMock.mockRejectedValue(new Error('overpass exhausted'));
        await expect(cache.getJunctionsAnchored(CLIENT, start, 'default', corridor))
            .rejects.toThrow('overpass exhausted');
        expect(junctionsMock).toHaveBeenCalledTimes(1);
    });
});
