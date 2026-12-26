// Fresh cache modules, a real-timer poll and the request constants shared by the suites that call cache.ts directly.
// Each of those suites declares its own vi.mock of overpass.js and log.js; the
// dynamic imports below resolve to them.

import { type Mock } from 'vitest';
import type { Bbox } from '../../src/overpass.js';
import { resetCacheModules } from './isolated-app.js';

export const BBOX: Bbox = { minLat: 60, minLng: 24, maxLat: 61, maxLng: 25 };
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
