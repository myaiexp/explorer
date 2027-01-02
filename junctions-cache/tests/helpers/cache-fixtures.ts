// Fresh cache modules, on-disk snapshots, a real-timer poll and the request constants for the cache store suites.
// Each suite that calls loadFresh declares its own vi.mock of overpass.js and log.js; the
// dynamic imports below resolve to them.

import { readFileSync, writeFileSync } from 'node:fs';
import { type Mock } from 'vitest';
import type { Bbox } from '../../src/overpass.js';
import { resetCacheModules, tmpCacheFile } from './isolated-app.js';

export const BBOX: Bbox = { minLat: 60, minLng: 24, maxLat: 61, maxLng: 25 };
// The key cache.ts stores BBOX under with the 'default' exclude. Written out, not
// derived from cache.ts: a changed format orphans every row in the deployed snapshot,
// so it has to fail a test.
export const BBOX_KEY = 'c|60.000,24.000,61.000,25.000|default';
export const CLIENT = '203.0.113.7';   // whose share of the Overpass slots a miss uses

// Fresh module instance + isolated state, with CACHE_PATH pointed at `cachePath`.
// The 200ms debounce is local to these suites: production default is 2000ms, and
// the real-timer save tests would otherwise wait that long. Set before the
// import — cache-store reads it once.
export async function loadFresh(cachePath: string) {
    return resetCacheModules(cachePath, async () => {
        if (process.env.CACHE_SAVE_DEBOUNCE_MS === undefined) {
            process.env.CACHE_SAVE_DEBOUNCE_MS = '200';
        }
        const overpass = await import('../../src/overpass.js');
        const logMod = await import('../../src/log.js');
        const cache = await import('../../src/cache.js');
        const { BodyTooLargeError } = await import('../../src/lib/read-capped.js');
        return {
            cache,
            // From the same module instances cache.ts sees, so instanceof holds.
            tooLarge: () => new BodyTooLargeError('overpass', 40, 32),
            incomplete: () => new overpass.OverpassIncompleteError('Query timed out'),
            junctionsMock: overpass.fetchJunctionsFromOverpass as unknown as Mock,
            log: logMod.log as unknown as Mock,
        };
    });
}

// Writes a snapshot in the store's on-disk format and returns its path, for loadFresh.
// cachedAt defaults to now because loadCache prunes by TTL: an arbitrary old
// timestamp would be dropped on load. loadCache reads neither the keys nor the
// points, so a row that is only counted can have any name and any array.
export function snapshotFile(entries: Record<string, { junctions: unknown[]; cachedAt?: number }>): string {
    const now = Date.now();
    const rows = Object.entries(entries).map(([key, { junctions, cachedAt = now }]) => [key, { junctions, cachedAt }]);
    const file = tmpCacheFile();
    writeFileSync(file, JSON.stringify(Object.fromEntries(rows)));
    return file;
}

export function snapshotKeys(file: string): string[] {
    return Object.keys(JSON.parse(readFileSync(file, 'utf8')));
}

// Real-timer poll (the save tests run on real timers so the 200ms debounce and
// the real fs write actually happen).
export function waitFor(pred: () => boolean, timeoutMs = 3000): Promise<void> {
    const start = Date.now();
    return new Promise((resolve, reject) => {
        const tick = () => {
            let ok = false;
            try { ok = pred(); } catch { ok = false; }
            if (ok) return resolve();
            if (Date.now() - start > timeoutMs) return reject(new Error('waitFor timeout'));
            setTimeout(tick, 10);
        };
        tick();
    });
}
