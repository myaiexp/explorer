// @vitest-environment node
// Tests for junctions-cache/src/cache.ts getJunctions — inflight dedup, cache keys and hits.
//
// cache.ts (the inflight map) and cache-store.ts (the store) hold singleton
// state, so each stateful test gets fresh modules via loadFresh()
// (tests/helpers/cache-fixtures.ts).

import { describe, test, expect, vi } from 'vitest';
import { installIsolatedLifecycle, tmpCacheFile } from './helpers/isolated-app.js';
import { BBOX, CLIENT, loadFresh } from './helpers/cache-fixtures.js';

// Mock the Overpass boundary so dedup/persistence tests are deterministic and
// never hit the network. Mock log to keep test output clean and to assert the
// load/save log events. (Both are user modules, so the mocks apply transitively to
// cache.ts and cache-store.ts — vitest does NOT extend that to cache-store.ts's
// node:fs/promises import, so the persistence tests use a real temp file and observe real fs.)
vi.mock('../src/overpass.js', async importOriginal => ({
    ...(await importOriginal<typeof import('../src/overpass.js')>()),
    fetchJunctionsFromOverpass: vi.fn(),
}));
vi.mock('../src/log.js', () => ({ log: vi.fn(), getRecentLogs: vi.fn() }));

// No fake timers in the lifecycle: the tests that need them opt in. Cleanup drops
// the tuning env (read once at import) and the temp dirs.

installIsolatedLifecycle();

// ── getJunctions — inflight dedup + key quantization ─────────────────────────

describe('getJunctions', () => {
    test('two concurrent identical requests share one Overpass call (inflight dedup)', async () => {
        vi.useFakeTimers();
        const { cache, fetchMock } = await loadFresh(tmpCacheFile());
        let resolveFetch: (v: { lat: number; lng: number }[]) => void = () => {};
        fetchMock.mockReturnValue(new Promise(r => { resolveFetch = r; }));

        const p1 = cache.getJunctions(CLIENT, BBOX, 'default');
        const p2 = cache.getJunctions(CLIENT, BBOX, 'default');
        // The second call sees the first's inflight promise — fetch fired once.
        expect(fetchMock).toHaveBeenCalledTimes(1);

        resolveFetch([{ lat: 60.5, lng: 24.5 }]);
        const [r1, r2] = await Promise.all([p1, p2]);

        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(r1).toEqual({ cache: 'miss', points: [{ lat: 60.5, lng: 24.5 }], overpassMs: expect.any(Number) });
        // Waiter joined the in-flight Overpass fetch — not an in-memory hit.
        expect(r2).toEqual({ cache: 'coalesced', points: [{ lat: 60.5, lng: 24.5 }], overpassMs: expect.any(Number) });
    });

    test('a rejecting Overpass fetch rejects every concurrent waiter with the same error, then clears inflight', async () => {
        vi.useFakeTimers();
        const { cache, fetchMock } = await loadFresh(tmpCacheFile());
        const boom = new Error('overpass 504');
        let rejectFetch: (e: Error) => void = () => {};
        fetchMock.mockReturnValueOnce(new Promise((_resolve, reject) => { rejectFetch = reject; }));

        const p1 = cache.getJunctions(CLIENT, BBOX, 'default');
        const p2 = cache.getJunctions(CLIENT, BBOX, 'default');
        // p2 shares p1's inflight promise — only one fetch is in flight.
        expect(fetchMock).toHaveBeenCalledTimes(1);

        // Attach handlers before rejecting so both rejections are observed
        // (no unhandled-rejection noise) and we can assert the propagated value.
        const e1 = p1.catch(e => e);
        const e2 = p2.catch(e => e);
        rejectFetch(boom);

        // Both waiters reject with the identical error instance — the second
        // caller is not insulated from the shared promise's failure.
        expect(await e1).toBe(boom);
        expect(await e2).toBe(boom);
        expect(fetchMock).toHaveBeenCalledTimes(1);

        // The `finally` cleared the inflight entry (and nothing was stored), so a
        // fresh call re-fetches rather than re-awaiting the dead rejected promise.
        fetchMock.mockResolvedValueOnce([{ lat: 60.5, lng: 24.5 }]);
        const retry = await cache.getJunctions(CLIENT, BBOX, 'default');
        expect(retry).toEqual({ cache: 'miss', points: [{ lat: 60.5, lng: 24.5 }], overpassMs: expect.any(Number) });
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    test('a stored result is served from cache without re-fetching', async () => {
        vi.useFakeTimers();
        const { cache, fetchMock } = await loadFresh(tmpCacheFile());
        fetchMock.mockResolvedValue([{ lat: 60.5, lng: 24.5 }]);

        const first = await cache.getJunctions(CLIENT, BBOX, 'default');
        const second = await cache.getJunctions(CLIENT, BBOX, 'default');

        expect(first.cache).toBe('miss');
        expect(second).toEqual({ cache: 'hit', points: [{ lat: 60.5, lng: 24.5 }] });
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    // A caller may build the bbox around its start, so the edges are treated like
    // one: neither the query nor the key on disk holds them past 3 decimals.
    test('fetches the bbox rounded outward to 3 decimals and returns only what was asked for', async () => {
        vi.useFakeTimers();
        const { cache, fetchMock } = await loadFresh(tmpCacheFile());
        const inside = { lat: 60.18, lng: 24.95 };
        const inTheMargin = { lat: 60.1611, lng: 24.95 };
        fetchMock.mockResolvedValue([inside, inTheMargin]);

        const r = await cache.getJunctions(CLIENT,
            { minLat: 60.16123, minLng: 24.92345, maxLat: 60.24234, maxLng: 25.08456 }, 'default');

        expect(fetchMock).toHaveBeenCalledWith(
            { minLat: 60.161, minLng: 24.923, maxLat: 60.243, maxLng: 25.085 }, 'default');
        expect(r.points).toEqual([inside]);
    });

    test('bboxes that round outward to the same box share one entry, each getting its own window', async () => {
        vi.useFakeTimers();
        const { cache, fetchMock } = await loadFresh(tmpCacheFile());
        const edge = { lat: 60.0002, lng: 24.5 };
        fetchMock.mockResolvedValue([edge, { lat: 60.5, lng: 24.5 }]);

        const whole = await cache.getJunctions(CLIENT, BBOX, 'default');
        const near = await cache.getJunctions(CLIENT, { ...BBOX, minLat: 60.0004 }, 'default');

        expect(whole.points).toHaveLength(2);
        expect(near).toEqual({ cache: 'hit', points: [{ lat: 60.5, lng: 24.5 }] });
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    test('the exclude preset is part of the key — winter does not reuse default', async () => {
        vi.useFakeTimers();
        const { cache, fetchMock } = await loadFresh(tmpCacheFile());
        fetchMock.mockResolvedValue([{ lat: 60.5, lng: 24.5 }]);

        await cache.getJunctions(CLIENT, BBOX, 'default');
        const winter = await cache.getJunctions(CLIENT, BBOX, 'winter');

        expect(winter.cache).toBe('miss');
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });
});
