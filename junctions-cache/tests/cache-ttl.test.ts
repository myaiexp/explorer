// @vitest-environment node
// Tests for the entry TTLs in junctions-cache/src/cache-store.ts — expiry on read, and the short TTL for empty results.

import { describe, test, expect, vi } from 'vitest';
import { writeFileSync } from 'node:fs';
import { installIsolatedLifecycle, tmpCacheFile } from './helpers/isolated-app.js';
import { BBOX, CLIENT, loadFresh } from './helpers/cache-fixtures.js';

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

// ── TTL on read — no stale serving ───────────────────────────────
//
// Without it an area's OSM roads would be served as first fetched for as long as
// the entry is stored. The entry and point caps, and pruning full-TTL entries from
// the loaded snapshot, are in cache-caps.test.ts.

describe('TTL on read', () => {
    test('an entry past the TTL is treated as a miss and refetched, not served stale', async () => {
        vi.useFakeTimers();
        process.env.CACHE_TTL_MS = String(60_000);   // 60s TTL for the test
        const { cache, junctionsMock } = await loadFresh(tmpCacheFile());
        junctionsMock.mockResolvedValueOnce([{ lat: 60.5, lng: 24.5 }]);
        junctionsMock.mockResolvedValueOnce([{ lat: 60.6, lng: 24.6 }]);

        expect((await cache.getJunctions(CLIENT, BBOX, 'default')).cache).toBe('miss');   // stored at t0
        expect((await cache.getJunctions(CLIENT, BBOX, 'default')).cache).toBe('hit');    // still within TTL

        vi.setSystemTime(Date.now() + 61_000);        // advance the clock past the TTL
        const afterTtl = await cache.getJunctions(CLIENT, BBOX, 'default');
        expect(afterTtl.cache).toBe('miss');          // expired → refetched, not served stale
        expect(afterTtl.points).toEqual([{ lat: 60.6, lng: 24.6 }]);  // the fresh fetch, not the old data
        expect(junctionsMock).toHaveBeenCalledTimes(2);
    });

    test('an expired entry is served fresh after the refetch, replacing the stale data', async () => {
        vi.useFakeTimers();
        process.env.CACHE_TTL_MS = String(60_000);
        const { cache, junctionsMock } = await loadFresh(tmpCacheFile());
        junctionsMock.mockResolvedValueOnce([{ lat: 60.1, lng: 24.1 }]);
        junctionsMock.mockResolvedValueOnce([{ lat: 60.2, lng: 24.2 }]);

        await cache.getJunctions(CLIENT, BBOX, 'default');    // miss → first answer
        vi.setSystemTime(Date.now() + 61_000);
        await cache.getJunctions(CLIENT, BBOX, 'default');    // expired → refetch → second answer
        const next = await cache.getJunctions(CLIENT, BBOX, 'default');
        expect(next).toEqual({ cache: 'hit', points: [{ lat: 60.2, lng: 24.2 }] }); // fresh value now cached
    });
});

// ── Short TTL for empty results ─────────────────────────────────
//
// An empty answer is a legitimate one for a genuinely bare area, so it is still
// cached — but it is also what a mid-diff-update or half-loaded Overpass returns,
// and at the full 30-day TTL a single transient empty pins "nothing near you" on
// that start for a month. The TTL is derived from the entry's own length, so it
// also applies to empties already sitting in the on-disk snapshot.
describe('empty-result TTL', () => {
    test('an empty result expires on the short TTL while a full one is still fresh', async () => {
        vi.useFakeTimers();
        process.env.CACHE_TTL_MS = String(60_000);
        process.env.CACHE_EMPTY_TTL_MS = String(5_000);
        const { cache, junctionsMock } = await loadFresh(tmpCacheFile());

        const EMPTY = { minLat: 60, minLng: 24, maxLat: 61, maxLng: 25 };
        const FULL = { minLat: 62, minLng: 26, maxLat: 63, maxLng: 27 };
        junctionsMock.mockResolvedValueOnce([]);                       // EMPTY, miss 1
        junctionsMock.mockResolvedValueOnce([{ lat: 62.1, lng: 26.1 }]);     // FULL, miss 1
        junctionsMock.mockResolvedValueOnce([{ lat: 60.2, lng: 24.2 }]);     // EMPTY, refetch

        expect((await cache.getJunctions(CLIENT, EMPTY, 'default')).cache).toBe('miss');
        expect((await cache.getJunctions(CLIENT, FULL, 'default')).cache).toBe('miss');
        // Both cached: an empty answer is still worth holding briefly.
        expect((await cache.getJunctions(CLIENT, EMPTY, 'default')).cache).toBe('hit');

        vi.setSystemTime(Date.now() + 6_000);   // past the empty TTL, inside the full one
        const empty = await cache.getJunctions(CLIENT, EMPTY, 'default');
        expect(empty.cache).toBe('miss');
        expect(empty.points).toEqual([{ lat: 60.2, lng: 24.2 }]);   // the transient empty is gone
        expect((await cache.getJunctions(CLIENT, FULL, 'default')).cache).toBe('hit');
    });

    test('prune drops an empty entry on the short TTL, keeping a same-age full one', async () => {
        vi.useFakeTimers();
        process.env.CACHE_TTL_MS = String(60_000);
        process.env.CACHE_EMPTY_TTL_MS = String(5_000);
        const file = tmpCacheFile();
        const { cache } = await loadFresh(file);

        // A snapshot written 6s ago: past the empty TTL, well inside the full one.
        const cachedAt = Date.now() - 6_000;
        writeFileSync(file, JSON.stringify({
            'a,b,c,d|default': { junctions: [], cachedAt },
            'e,f,g,h|default': { junctions: [{ lat: 1, lng: 1 }], cachedAt },
        }));
        await cache.loadCache();

        expect(cache.cacheSize()).toBe(1);   // the empty row pruned on load, the full one kept
    });

    test('an empty result is still cached — a bare area does not re-hit Overpass every request', async () => {
        vi.useFakeTimers();
        const { cache, junctionsMock } = await loadFresh(tmpCacheFile());
        junctionsMock.mockResolvedValue([]);

        expect((await cache.getJunctions(CLIENT, BBOX, 'default')).cache).toBe('miss');
        expect((await cache.getJunctions(CLIENT, BBOX, 'default')).cache).toBe('hit');
        expect(junctionsMock).toHaveBeenCalledTimes(1);
    });
});

// Production sets none of these variables, so the defaults are what runs there.
describe('the default TTLs', () => {
    const MINUTE = 60_000;
    const DAY = 24 * 60 * MINUTE;

    test.each([undefined, 'soon', '0', '-5'])('are 30 days, and 15 minutes for an empty result, with %s in the environment', async (value) => {
        if (value !== undefined) {
            process.env.CACHE_TTL_MS = value;
            process.env.CACHE_EMPTY_TTL_MS = value;
        }
        vi.useFakeTimers();
        const now = Date.now();
        const entry = (age: number, junctions: unknown[]) => ({ junctions, cachedAt: now - age });
        const road = [{ lat: 60.5, lng: 24.5 }];
        const file = tmpCacheFile();
        writeFileSync(file, JSON.stringify({
            'full, 30 days': entry(30 * DAY, road),
            'full, older': entry(30 * DAY + 1, road),
            'empty, 15 minutes': entry(15 * MINUTE, []),
            'empty, older': entry(15 * MINUTE + 1, []),
        }));
        const { cache, log } = await loadFresh(file);

        await cache.loadCache();

        expect(log).toHaveBeenCalledWith('INFO', expect.objectContaining({ event: 'cache_pruned_on_load', pruned: 2 }));
        expect(cache.cacheSize()).toBe(2);
    });
});
