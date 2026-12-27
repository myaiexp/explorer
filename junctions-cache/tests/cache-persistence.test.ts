// @vitest-environment node
// Tests for junctions-cache/src/cache-store.ts persistence — loadCache, the atomic save and its debounce.
// Node env (not the repo-root jsdom default): these tests use node:fs, which
// jsdom stubs out under vite7. The temp dir lives in tests/helpers/isolated-app.ts.

import { describe, test, expect, vi } from 'vitest';
import { chmodSync, writeFileSync, existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { installIsolatedLifecycle, tmpCacheFile, tmpDir } from './helpers/isolated-app.js';
import { BBOX, CLIENT, loadFresh, waitFor } from './helpers/cache-fixtures.js';

// Mock the Overpass boundary so persistence tests are deterministic and
// never hit the network. Mock log to keep test output clean and to assert the
// load/save log events. (Both are user modules, so the mocks apply transitively to
// cache.ts and cache-store.ts — vitest does NOT extend that to cache-store.ts's
// node:fs/promises import, so the persistence tests use a real temp file and observe real fs.)
vi.mock('../src/overpass.js', async importOriginal => ({
    ...(await importOriginal<typeof import('../src/overpass.js')>()),
    fetchJunctionsFromOverpass: vi.fn(),
}));
vi.mock('../src/log.js', () => ({ log: vi.fn(), getRecentLogs: vi.fn() }));

// No fake timers here — persistence tests drive the real debounce. Cleanup drops
// the tuning env (read once at import) and the temp dirs. restoreAllMocks
// un-patches vi.spyOn (the JSON.stringify save counter).

installIsolatedLifecycle();

// ── loadCache — ENOENT / corrupt JSON / valid roundtrip ──────────────────────

describe('loadCache', () => {
    test('a missing cache file leaves the store empty and logs cache_empty (no throw)', async () => {
        const { cache, log } = await loadFresh(join(tmpDir(), 'does-not-exist.json'));
        await cache.loadCache();
        expect(cache.cacheSize()).toBe(0);
        expect(log).toHaveBeenCalledWith('INFO', expect.objectContaining({ event: 'cache_empty' }));
    });

    test('a corrupt cache file is tolerated: store stays empty, WARN logged (no throw)', async () => {
        const file = tmpCacheFile();
        writeFileSync(file, '{ this is not valid json');
        const { cache, log } = await loadFresh(file);
        await cache.loadCache();
        expect(cache.cacheSize()).toBe(0);
        expect(log).toHaveBeenCalledWith('WARN', expect.objectContaining({ event: 'cache_load_failed' }));
    });

    test('a valid snapshot is loaded into the store and served as a hit', async () => {
        const file = tmpCacheFile();
        const key = 'c|60.000,24.000,61.000,25.000|default'; // BBOX's key
        // cachedAt must be recent: loadCache now applies the TTL, so a 1970-era
        // placeholder would be pruned as stale before the assertions run.
        writeFileSync(file, JSON.stringify({ [key]: { junctions: [{ lat: 60.5, lng: 24.5 }], cachedAt: Date.now() } }));
        const { cache, junctionsMock, log } = await loadFresh(file);

        await cache.loadCache();
        expect(cache.cacheSize()).toBe(1);
        expect(log).toHaveBeenCalledWith('INFO', expect.objectContaining({ event: 'cache_loaded', entries: 1 }));

        const r = await cache.getJunctions(CLIENT, BBOX, 'default');
        expect(r).toEqual({ cache: 'hit', points: [{ lat: 60.5, lng: 24.5 }] });
        expect(junctionsMock).not.toHaveBeenCalled();
    });

    // Corrupt individual rows were stored as-is (a later
    // getJunctions/filterToBbox would crash on them) with no signal. They must
    // be dropped on load AND surfaced via a WARN naming the count.
    test('corrupt individual entries are dropped, not stored, and a WARN names the count', async () => {
        const file = tmpCacheFile();
        const goodKey = 'c|60.000,24.000,61.000,25.000|default';
        writeFileSync(file, JSON.stringify({
            [goodKey]: { junctions: [{ lat: 60.5, lng: 24.5 }], cachedAt: Date.now() }, // recent → survives the load TTL
            'bad:junctions-not-array': { junctions: 'nope', cachedAt: 1 },
            'bad:missing-cachedAt': { junctions: [] },
            'bad:cachedAt-not-number': { junctions: [], cachedAt: 'soon' },
            'bad:null-entry': null,
        }));
        const { cache, log } = await loadFresh(file);

        await cache.loadCache();

        // Only the well-formed row survives — the four malformed ones are gone.
        expect(cache.cacheSize()).toBe(1);
        // The loss is surfaced, not silently swallowed.
        expect(log).toHaveBeenCalledWith('WARN', expect.objectContaining({
            event: 'cache_entries_dropped', dropped: 4, kept: 1,
        }));
        // The happy-path summary still fires with the survivor count.
        expect(log).toHaveBeenCalledWith('INFO', expect.objectContaining({ event: 'cache_loaded', entries: 1 }));
    });

    // Guards the byte-for-byte happy path: a clean snapshot must not emit a
    // spurious cache_entries_dropped WARN.
    test('a fully valid snapshot drops nothing and logs no cache_entries_dropped WARN', async () => {
        const file = tmpCacheFile();
        const key = 'c|60.000,24.000,61.000,25.000|default';
        // cachedAt must be recent: loadCache now applies the TTL, so a 1970-era
        // placeholder would be pruned as stale before the assertions run.
        writeFileSync(file, JSON.stringify({ [key]: { junctions: [{ lat: 60.5, lng: 24.5 }], cachedAt: Date.now() } }));
        const { cache, log } = await loadFresh(file);

        await cache.loadCache();

        expect(cache.cacheSize()).toBe(1);
        expect(log).not.toHaveBeenCalledWith('WARN', expect.objectContaining({ event: 'cache_entries_dropped' }));
    });
});

// ── saveCache — atomic tmp-write + rename, persisted across a reload ──────────
//
// vitest can't intercept cache-store.ts's node:fs/promises import (a source module's
// builtin import bypasses both vi.mock and vi.spyOn — the ESM namespace is
// non-configurable), so these tests run on real timers against a real temp file
// and assert the observable filesystem + log effects rather than spying on fs.

describe('saveCache (driven via a getJunctions miss)', () => {
    test('debounced atomic write persists and roundtrips through a fresh loadCache', async () => {
        const file = tmpCacheFile();
        const { cache, junctionsMock, log } = await loadFresh(file);
        junctionsMock.mockResolvedValue([{ lat: 60.5, lng: 24.5 }]);

        await cache.getJunctions(CLIENT, BBOX, 'default');     // miss → schedules the debounced save
        expect(existsSync(file)).toBe(false);          // not written synchronously — debounce pending

        await waitFor(() => existsSync(file));         // the debounced rename lands the file

        // Atomic write: a "<path>.tmp" is written then renamed onto <path>, so no
        // tmp is left behind and the save never errors (a direct write to <path>
        // or a swapped rename would throw ENOENT → cache_save_failed).
        expect(existsSync(file + '.tmp')).toBe(false);
        expect(log).not.toHaveBeenCalledWith('ERROR', expect.objectContaining({ event: 'cache_save_failed' }));

        // The on-disk JSON is exactly the stored entry.
        const onDisk = JSON.parse(readFileSync(file, 'utf8'));
        expect(onDisk['c|60.000,24.000,61.000,25.000|default'].junctions).toEqual([{ lat: 60.5, lng: 24.5 }]);

        // Roundtrip: a brand-new module reading the same file serves a hit.
        const fresh = await loadFresh(file);
        await fresh.cache.loadCache();
        expect(fresh.cache.cacheSize()).toBe(1);
        const r = await fresh.cache.getJunctions(CLIENT, BBOX, 'default'); // 'hit' ⇒ served from the loaded file, not re-fetched
        expect(r).toEqual({ cache: 'hit', points: [{ lat: 60.5, lng: 24.5 }] });
    });

    test('the snapshot directory is made when it does not exist yet', async () => {
        const file = join(tmpDir(), 'data', 'cache.json');
        const { cache, junctionsMock } = await loadFresh(file);
        junctionsMock.mockResolvedValue([{ lat: 60.5, lng: 24.5 }]);
        await cache.getJunctions(CLIENT, BBOX, 'default');
        await waitFor(() => existsSync(file));
    });

    test('the snapshot is owner-read/write only even when umask would allow 0644', async () => {
        const file = tmpCacheFile();
        // The suite default is already 0022. Pin it: a process umask of 0077
        // would hide a writeFile that forgot the mode.
        const prev = process.umask(0o022);
        try {
            const { cache, junctionsMock } = await loadFresh(file);
            junctionsMock.mockResolvedValue([{ lat: 60.5, lng: 24.5 }]);
            await cache.getJunctions(CLIENT, BBOX, 'default');
            await waitFor(() => existsSync(file));
            expect(statSync(file).mode & 0o777).toBe(0o600);
        } finally {
            process.umask(prev);
        }
    });

    test('a leftover world-readable tmp is tightened before it becomes the snapshot', async () => {
        const file = tmpCacheFile();
        // writeFile's mode is applied only when the file is created. A tmp left
        // behind by a crash keeps its old mode unless saveCache chmods it.
        writeFileSync(file + '.tmp', '{}', { mode: 0o644 });
        const prev = process.umask(0o022);
        try {
            const { cache, junctionsMock } = await loadFresh(file);
            junctionsMock.mockResolvedValue([{ lat: 60.5, lng: 24.5 }]);
            await cache.getJunctions(CLIENT, BBOX, 'default');
            await waitFor(() => existsSync(file));
            expect(existsSync(file + '.tmp')).toBe(false);
            expect(statSync(file).mode & 0o777).toBe(0o600);
        } finally {
            process.umask(prev);
        }
    });
});

// ── bumpAndSave — debounce + coalescing ─────────────────────────────────────

describe('bumpAndSave', () => {
    test('a burst of misses is debounced and coalesced into a single snapshot write', async () => {
        const file = tmpCacheFile();
        const { cache, junctionsMock } = await loadFresh(file);
        junctionsMock.mockResolvedValue([{ lat: 60.5, lng: 24.5 }]);

        // Save counter: cache-store.ts calls JSON.stringify only inside saveCache, on an
        // object whose keys are cache keys (they contain '|'). fs itself can't be
        // spied from here, so the stringify count is the observable save count.
        const jsonSpy = vi.spyOn(JSON, 'stringify');
        const saves = () => jsonSpy.mock.calls.filter((c) => {
            const o = c[0] as unknown;
            return !!o && typeof o === 'object' && !Array.isArray(o)
                && Object.keys(o as object).some((k) => k.includes('|'));
        }).length;

        await cache.getJunctions(CLIENT, { minLat: 60, minLng: 24, maxLat: 61, maxLng: 25 }, 'default'); // miss → schedule
        await cache.getJunctions(CLIENT, { minLat: 61, minLng: 25, maxLat: 62, maxLng: 26 }, 'default'); // miss → generation++, no 2nd chain

        await new Promise((r) => setTimeout(r, 60));   // still inside the 200ms debounce window
        expect(saves()).toBe(0);                       // nothing written yet — the burst is held

        await waitFor(() => existsSync(file));         // window elapses → the coalesced write lands
        expect(saves()).toBe(1);                       // both misses produced exactly one save

        const onDisk = JSON.parse(readFileSync(file, 'utf8'));
        expect(Object.keys(onDisk)).toHaveLength(2);   // the single snapshot holds both entries
    });

    test('a failed snapshot write is logged and does not stick, so a later miss still saves', async () => {
        const dir = tmpDir();
        const file = join(dir, 'cache.json');
        const { cache, junctionsMock, log } = await loadFresh(file);
        junctionsMock.mockResolvedValue([{ lat: 60.5, lng: 24.5 }]);

        try {
            await cache.getJunctions(CLIENT, BBOX, 'default');
            // The debounced write has not started. A mode the owner cannot
            // write makes saveCache reject; the catch must clear `saving` or
            // every later bumpAndSave returns early and the snapshot stops.
            chmodSync(dir, 0o555);
            await waitFor(() => log.mock.calls.some((c) =>
                c[0] === 'ERROR' && (c[1] as { event?: string }).event === 'cache_save_failed'));
            expect(existsSync(file)).toBe(false);

            chmodSync(dir, 0o755);
            await cache.getJunctions(CLIENT, { minLat: 61, minLng: 25, maxLat: 62, maxLng: 26 }, 'default');
            await waitFor(() => existsSync(file));
        } finally {
            chmodSync(dir, 0o755);
        }

        const onDisk = JSON.parse(readFileSync(file, 'utf8'));
        expect(Object.keys(onDisk)).toHaveLength(2);
    });
});
