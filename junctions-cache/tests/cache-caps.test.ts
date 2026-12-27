// @vitest-environment node
// Tests for the store bounds in junctions-cache/src/cache-store.ts — the entry and point caps, and pruning on load.
// Node env (not the repo-root jsdom default): these tests use node:fs, which
// jsdom stubs out under vite7.

import { describe, test, expect, vi } from 'vitest';
import { writeFileSync, readFileSync } from 'node:fs';
import { installIsolatedLifecycle, tmpCacheFile } from './helpers/isolated-app.js';
import { BBOX, CLIENT, loadFresh, waitFor } from './helpers/cache-fixtures.js';

// Mock the Overpass boundary so these tests are deterministic and never hit the
// network. Mock log to keep test output clean and to assert the prune event.
vi.mock('../src/overpass.js', async importOriginal => ({
    ...(await importOriginal<typeof import('../src/overpass.js')>()),
    fetchJunctionsFromOverpass: vi.fn(),
}));
vi.mock('../src/log.js', () => ({ log: vi.fn(), getRecentLogs: vi.fn() }));

// No fake timers in the lifecycle: the tests that need them opt in. Cleanup drops
// the tuning env (read once at import) and the temp dirs.

installIsolatedLifecycle();

describe('max-entry cap (oldest-first eviction)', () => {
    test('inserting past the cap evicts the oldest entry by cachedAt, keeping newer ones', async () => {
        vi.useFakeTimers();
        process.env.CACHE_MAX_ENTRIES = '2';
        const { cache, junctionsMock } = await loadFresh(tmpCacheFile());
        junctionsMock.mockResolvedValue([{ lat: 1, lng: 1 }]);

        const A = { minLat: 60, minLng: 24, maxLat: 61, maxLng: 25 };
        const B = { minLat: 62, minLng: 26, maxLat: 63, maxLng: 27 };
        const C = { minLat: 64, minLng: 28, maxLat: 65, maxLng: 29 };

        await cache.getJunctions(CLIENT, A, 'default');       // oldest
        vi.setSystemTime(Date.now() + 1000);
        await cache.getJunctions(CLIENT, B, 'default');
        vi.setSystemTime(Date.now() + 1000);
        await cache.getJunctions(CLIENT, C, 'default');        // 3rd insert → cap 2 → evicts A

        expect(cache.cacheSize()).toBe(2);
        // A was evicted → re-requesting it re-fetches; B and C are still hits.
        expect((await cache.getJunctions(CLIENT, B, 'default')).cache).toBe('hit');
        expect((await cache.getJunctions(CLIENT, C, 'default')).cache).toBe('hit');
        const a = await cache.getJunctions(CLIENT, A, 'default');
        expect(a.cache).toBe('miss');
    });
});

describe('max-points cap (oldest-first eviction)', () => {
    const A = { minLat: 60, minLng: 24, maxLat: 61, maxLng: 25 };
    const B = { minLat: 62, minLng: 26, maxLat: 63, maxLng: 27 };
    const C = { minLat: 64, minLng: 28, maxLat: 65, maxLng: 29 };

    test('inserting past the point budget evicts oldest-first until under the cap', async () => {
        vi.useFakeTimers();
        process.env.CACHE_MAX_POINTS = '3';
        process.env.CACHE_MAX_ENTRIES = '100'; // entry cap must not be the limiter
        const { cache, junctionsMock } = await loadFresh(tmpCacheFile());

        // 2 pts each: A then B → total 4 > 3 → evict A. Persistent mock so A's
        // later refetch (the miss assertion) still has a junctions array.
        junctionsMock.mockResolvedValue([{ lat: 1, lng: 1 }, { lat: 1.1, lng: 1.1 }]);

        await cache.getJunctions(CLIENT, A, 'default');
        vi.setSystemTime(Date.now() + 1000);
        await cache.getJunctions(CLIENT, B, 'default');

        expect(cache.cacheSize()).toBe(1);
        expect((await cache.getJunctions(CLIENT, B, 'default')).cache).toBe('hit');
        expect((await cache.getJunctions(CLIENT, A, 'default')).cache).toBe('miss');
    });

    test('a single entry larger than the point budget is kept — no miss-loop', async () => {
        vi.useFakeTimers();
        process.env.CACHE_MAX_POINTS = '1';
        const { cache, junctionsMock } = await loadFresh(tmpCacheFile());
        junctionsMock.mockResolvedValue([{ lat: 1, lng: 1 }, { lat: 2, lng: 2 }, { lat: 3, lng: 3 }]);

        expect((await cache.getJunctions(CLIENT, A, 'default')).cache).toBe('miss');
        // Evicting the only entry would force every subsequent request to miss.
        expect((await cache.getJunctions(CLIENT, A, 'default')).cache).toBe('hit');
        expect(cache.cacheSize()).toBe(1);
        expect(junctionsMock).toHaveBeenCalledTimes(1);
    });

    test('two over-budget entries keep only the newest', async () => {
        vi.useFakeTimers();
        process.env.CACHE_MAX_POINTS = '3';
        const { cache, junctionsMock } = await loadFresh(tmpCacheFile());
        junctionsMock.mockResolvedValue([{ lat: 1, lng: 1 }, { lat: 2, lng: 2 }, { lat: 3, lng: 3 }, { lat: 4, lng: 4 }]); // 4 pts each

        await cache.getJunctions(CLIENT, A, 'default');
        vi.setSystemTime(Date.now() + 1000);
        await cache.getJunctions(CLIENT, B, 'default');

        expect(cache.cacheSize()).toBe(1);
        expect((await cache.getJunctions(CLIENT, B, 'default')).cache).toBe('hit');
        expect((await cache.getJunctions(CLIENT, A, 'default')).cache).toBe('miss');
    });

    test('point budget and entry cap both apply — whichever is tighter wins', async () => {
        vi.useFakeTimers();
        process.env.CACHE_MAX_ENTRIES = '2';
        process.env.CACHE_MAX_POINTS = '100';
        const { cache, junctionsMock } = await loadFresh(tmpCacheFile());
        junctionsMock.mockResolvedValue([{ lat: 1, lng: 1 }]); // 1 pt each — entry cap binds

        await cache.getJunctions(CLIENT, A, 'default');
        vi.setSystemTime(Date.now() + 1000);
        await cache.getJunctions(CLIENT, B, 'default');
        vi.setSystemTime(Date.now() + 1000);
        await cache.getJunctions(CLIENT, C, 'default');

        expect(cache.cacheSize()).toBe(2);
        expect((await cache.getJunctions(CLIENT, B, 'default')).cache).toBe('hit');
        expect((await cache.getJunctions(CLIENT, C, 'default')).cache).toBe('hit');
        expect((await cache.getJunctions(CLIENT, A, 'default')).cache).toBe('miss');
    });
});

describe('loadCache pruning (TTL + cap on the snapshot)', () => {
    test('drops entries past the TTL on load, keeps fresh ones, and shrinks the file', async () => {
        const file = tmpCacheFile();
        const freshKey = 'c|60.000,24.000,61.000,25.000|default';
        const staleKey = 'c|10.000,10.000,11.000,11.000|default';
        const now = Date.now();
        writeFileSync(file, JSON.stringify({
            [freshKey]: { junctions: [{ lat: 60.5, lng: 24.5 }], cachedAt: now },
            [staleKey]: { junctions: [{ lat: 10.5, lng: 10.5 }], cachedAt: now - 40 * 24 * 60 * 60 * 1000 }, // 40d old
        }));
        const { cache, log } = await loadFresh(file);

        await cache.loadCache();

        expect(cache.cacheSize()).toBe(1);            // stale one pruned in memory
        expect(log).toHaveBeenCalledWith('INFO', expect.objectContaining({ event: 'cache_pruned_on_load', pruned: 1 }));
        // The debounced save shrinks the on-disk snapshot to just the fresh key.
        await waitFor(() => Object.keys(JSON.parse(readFileSync(file, 'utf8'))).length === 1);
        expect(Object.keys(JSON.parse(readFileSync(file, 'utf8')))).toEqual([freshKey]);
    });

    test('enforces the point budget on load, keeping the newest by cachedAt', async () => {
        process.env.CACHE_MAX_POINTS = '3';
        const file = tmpCacheFile();
        const now = Date.now();
        const oldKey = 'c|10.000,10.000,11.000,11.000|default';
        const newKey = 'c|60.000,24.000,61.000,25.000|default';
        writeFileSync(file, JSON.stringify({
            [oldKey]: { junctions: [{ lat: 10, lng: 10 }, { lat: 10.1, lng: 10.1 }], cachedAt: now - 1000 },
            [newKey]: { junctions: [{ lat: 60.5, lng: 24.5 }, { lat: 60.6, lng: 24.6 }], cachedAt: now },
        }));
        const { cache } = await loadFresh(file);

        await cache.loadCache();

        expect(cache.cacheSize()).toBe(1);
        const r = await cache.getJunctions(CLIENT, BBOX, 'default');
        expect(r).toEqual({ cache: 'hit', points: [{ lat: 60.5, lng: 24.5 }, { lat: 60.6, lng: 24.6 }] });
        await waitFor(() => Object.keys(JSON.parse(readFileSync(file, 'utf8'))).length === 1);
    });

    test('enforces the entry cap on load, keeping the newest by cachedAt', async () => {
        process.env.CACHE_MAX_ENTRIES = '1';
        const file = tmpCacheFile();
        const now = Date.now();
        const oldKey = 'c|10.000,10.000,11.000,11.000|default';
        const newKey = 'c|60.000,24.000,61.000,25.000|default';
        writeFileSync(file, JSON.stringify({
            [oldKey]: { junctions: [{ lat: 10.5, lng: 10.5 }], cachedAt: now - 1000 },
            [newKey]: { junctions: [{ lat: 60.5, lng: 24.5 }], cachedAt: now },
        }));
        const { cache } = await loadFresh(file);

        await cache.loadCache();

        expect(cache.cacheSize()).toBe(1);
        // The newer entry survived the cap; the older one was evicted.
        const r = await cache.getJunctions(CLIENT, BBOX, 'default');
        expect(r).toEqual({ cache: 'hit', points: [{ lat: 60.5, lng: 24.5 }] });
        // Drain the prune-on-load save (real timer) so its debounced write can't
        // leak past this test into a later one.
        await waitFor(() => Object.keys(JSON.parse(readFileSync(file, 'utf8'))).length === 1);
    });

    test('a snapshot fully within the TTL and cap is not pruned (no cache_pruned_on_load)', async () => {
        const file = tmpCacheFile();
        const key = 'c|60.000,24.000,61.000,25.000|default';
        writeFileSync(file, JSON.stringify({ [key]: { junctions: [{ lat: 60.5, lng: 24.5 }], cachedAt: Date.now() } }));
        const { cache, log } = await loadFresh(file);

        await cache.loadCache();

        expect(cache.cacheSize()).toBe(1);
        expect(log).not.toHaveBeenCalledWith('INFO', expect.objectContaining({ event: 'cache_pruned_on_load' }));
    });
});

// Production sets neither variable. loadCache does not look inside `junctions`, so
// zeros stand in for points and keep a snapshot at the point budget small.
describe('the default caps', () => {
    const zeros = (n: number) => Array(n).fill(0);

    test.each([
        ['500 entries', Array.from({ length: 501 }, () => 1), 500],
        ['1,000,000 points', [1, 999_999, 1], 2],
    ])('are %s', async (_name, sizes, kept) => {
        const now = Date.now();
        const file = tmpCacheFile();
        writeFileSync(file, JSON.stringify(Object.fromEntries(sizes.map((size, i) => (
            [`entry ${i}`, { junctions: zeros(size), cachedAt: now - i }])))));
        const { cache, log } = await loadFresh(file);

        await cache.loadCache();

        expect(cache.cacheSize()).toBe(kept);
        // Drain the prune-on-load save, so its write cannot outlive the temp dir.
        await waitFor(() => Object.keys(JSON.parse(readFileSync(file, 'utf8'))).length === kept);
        expect(log).toHaveBeenCalledWith('INFO', expect.objectContaining({ event: 'cache_pruned_on_load', pruned: 1 }));
    });
});
