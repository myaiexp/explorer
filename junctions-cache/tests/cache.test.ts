// @vitest-environment node
// Tests for junctions-cache/src/cache.ts and cache-store.ts — in-memory cache, persistence, dedup.
// Node env (not the repo-root jsdom default): these tests use node:fs, which
// jsdom stubs out under vite7. The temp dir lives in tests/helpers/isolated-app.ts.
//
// Both modules hold singleton state: cache.ts the inflight map, cache-store.ts
// store/generation/saving. cache-store.ts also reads CACHE_PATH once at import, so
// each stateful test gets fresh modules via loadFresh() (resetCacheModules in
// tests/helpers/isolated-app.ts).

import { describe, test, expect, vi, type Mock } from 'vitest';
import { chmodSync, writeFileSync, existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { wideBboxFromStart } from '../src/cache.js';
import type { Bbox } from '../src/overpass.js';
import {
    installIsolatedLifecycle,
    resetCacheModules,
    tmpCacheFile,
    tmpDir,
} from './helpers/isolated-app.js';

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

const BBOX: Bbox = { minLat: 60, minLng: 24, maxLat: 61, maxLng: 25 };
const CLIENT = '203.0.113.7';   // whose share of the Overpass slots a miss uses

// Fresh module instance + isolated state, with CACHE_PATH pointed at `cachePath`.
// The 200ms debounce is local to this file: production default is 2000ms, and
// the real-timer save tests would otherwise wait that long. Set before the
// import — cache-store reads it once.
async function loadFresh(cachePath: string) {
    return resetCacheModules(cachePath, async () => {
        if (process.env.CACHE_SAVE_DEBOUNCE_MS === undefined) {
            process.env.CACHE_SAVE_DEBOUNCE_MS = '200';
        }
        const overpass = await import('../src/overpass.js');
        const logMod = await import('../src/log.js');
        const cache = await import('../src/cache.js');
        const { BodyTooLargeError } = await import('../src/lib/read-capped.js');
        return {
            cache,
            // From the same module instances cache.ts sees, so instanceof holds.
            tooLarge: () => new BodyTooLargeError('overpass', 40, 32),
            incomplete: () => new overpass.OverpassIncompleteError('Query timed out'),
            fetchMock: overpass.fetchJunctionsFromOverpass as unknown as Mock,
            log: logMod.log as unknown as Mock,
        };
    });
}

// Real-timer poll (the save tests run on real timers so the 200ms debounce and
// the real fs write actually happen).
function waitFor(pred: () => boolean, timeoutMs = 3000): Promise<void> {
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

// No fake timers here — persistence tests drive the real debounce, and the
// wideBbox tests never opt in. Cleanup still drops the tuning env (read once
// at import) and the temp dirs. restoreAllMocks un-patches vi.spyOn (the
// JSON.stringify save counter).
installIsolatedLifecycle();

// ── wideBboxFromStart — km→degree conversion, cos(lat), pole/lng clamping ─────

// The box is built from the start rounded to 3 decimals, so it is padded by the
// most that rounding can move a start.
const ROUNDING = 0.0005;

describe('wideBboxFromStart', () => {
    // The box goes to a third party while local Overpass is down, and its centre
    // is the start it was built from.
    test('starts that round to one cache key get the same box, so it gives away no more than the key', () => {
        const boxes = [[60.2123456, 24.2654321], [60.2115001, 24.2645001], [60.2124999, 24.2654999]]
            .map(([startLat, startLng]) => wideBboxFromStart({ startLat: startLat!, startLng: startLng!, maxKm: 5 }));
        expect(boxes[1]).toEqual(boxes[0]);
        expect(boxes[2]).toEqual(boxes[0]);
        expect((boxes[0]!.minLat + boxes[0]!.maxLat) / 2).toBeCloseTo(60.212, 9);
        expect((boxes[0]!.minLng + boxes[0]!.maxLng) / 2).toBeCloseTo(24.265, 9);
    });

    test('the box covers start ± maxKm wherever in its rounding cell the start is', () => {
        for (let i = 0; i <= 200; i++) {
            const startLat = 59.8 + i * 0.0517;
            const startLng = 20.1 + i * 0.05713;
            const maxKm = 1 + (i % 50);
            const latPad = maxKm / 111;
            const lngPad = maxKm / (111 * Math.cos(startLat * Math.PI / 180));
            const b = wideBboxFromStart({ startLat, startLng, maxKm });
            const floatNoise = 1e-9;
            expect(b.minLat).toBeLessThanOrEqual(startLat - latPad + floatNoise);
            expect(b.maxLat).toBeGreaterThanOrEqual(startLat + latPad - floatNoise);
            expect(b.minLng).toBeLessThanOrEqual(startLng - lngPad + floatNoise);
            expect(b.maxLng).toBeGreaterThanOrEqual(startLng + lngPad - floatNoise);
        }
    });

    test('mid-latitude (60°): lng padding is 1/cos(60°)=2× the lat padding', () => {
        const b = wideBboxFromStart({ startLat: 60, startLng: 24, maxKm: 10 });
        // latPad = 10/111 ; lngPad = 10/(111·cos60°) = 10/(111·0.5)
        expect(b.minLat).toBeCloseTo(60 - 10 / 111 - ROUNDING, 6);
        expect(b.maxLat).toBeCloseTo(60 + 10 / 111 + ROUNDING, 6);
        expect(b.minLng).toBeCloseTo(24 - 10 / 55.5 - ROUNDING, 5);
        expect(b.maxLng).toBeCloseTo(24 + 10 / 55.5 + ROUNDING, 5);
        const latPad = b.maxLat - 60 - ROUNDING;
        const lngPad = b.maxLng - 24 - ROUNDING;
        expect(lngPad / latPad).toBeCloseTo(2, 4); // 1/cos(60°)
    });

    test('high latitude (70°N): lng padding inflated by 1/cos(70°)', () => {
        const b = wideBboxFromStart({ startLat: 70, startLng: 25, maxKm: 5 });
        // Independently computed: cos(70°)=0.34202014, lngPad=5/(111·0.34202014).
        expect(b.minLat).toBeCloseTo(69.95495495 - ROUNDING, 6);
        expect(b.maxLat).toBeCloseTo(70.04504505 + ROUNDING, 6);
        expect(b.minLng).toBeCloseTo(24.8682970991 - ROUNDING, 5);
        expect(b.maxLng).toBeCloseTo(25.1317029009 + ROUNDING, 5);
        const latPad = b.maxLat - 70 - ROUNDING;
        const lngPad = b.maxLng - 25 - ROUNDING;
        expect(lngPad / latPad).toBeCloseTo(1 / Math.cos(70 * Math.PI / 180), 3);
    });

    test('near the north pole: lat clamps to 90, lng clamps to 180, cos floored at 0.05', () => {
        const b = wideBboxFromStart({ startLat: 89.99, startLng: 179.5, maxKm: 200 });
        expect(b.maxLat).toBe(90);          // 89.99 + 200/111 = 91.79 → clamped
        expect(b.maxLng).toBe(180);         // 179.5 + 200/5.55 = 215.5 → clamped
        expect(b.minLat).toBeCloseTo(89.99 - 200 / 111 - ROUNDING, 6);
        // cos(89.99°)≈0.000175; without the 0.05 floor lngPad would blow up and
        // minLng would clamp to -180. The 0.05 floor keeps it at 179.5-200/5.55.
        expect(b.minLng).toBeCloseTo(179.5 - 200 / 5.55 - ROUNDING, 5);
    });

    test('near the south pole: lat clamps to -90, lng clamps to -180', () => {
        const b = wideBboxFromStart({ startLat: -89.99, startLng: -179.5, maxKm: 200 });
        expect(b.minLat).toBe(-90);
        expect(b.minLng).toBe(-180);
        expect(b.maxLat).toBeCloseTo(-89.99 + 200 / 111 + ROUNDING, 6);
        expect(b.maxLng).toBeCloseTo(-179.5 + 200 / 5.55 + ROUNDING, 5);
    });

    test('maxKm is rounded up (ceil) before conversion', () => {
        const b = wideBboxFromStart({ startLat: 0, startLng: 0, maxKm: 4.2 });
        // ceil(4.2)=5 → pad 5/111, not 4.2/111. cos(0)=1 so lat/lng pads match.
        expect(b.maxLat).toBeCloseTo(5 / 111 + ROUNDING, 6);
        expect(b.maxLng).toBeCloseTo(5 / 111 + ROUNDING, 6);
    });

    // Regression guard for the `Math.max(0.05, cos(lat))` floor (audit #3160).
    // The 89.99° tests above pin exact clamp values; these pin the *property* the
    // floor exists for. Mutation-killing: at 89.95° with startLng 0 (away from the
    // ±180 clamp) the floor caps lngPad at 10/(111·0.05) ≈ 1.8°, whereas dropping
    // the floor would let cos(89.95°)≈0.000873 inflate it to ≈103° — a near-global
    // strip. Asserting the bound therefore fails if the floor is removed (the
    // ±180 clamp can't mask it here, unlike at startLng 179.9).
    test('cos floor BOUNDS lng padding at high latitude instead of letting it explode (audit #3160)', () => {
        const flooredLngPad = 10 / (111 * 0.05) + ROUNDING;   // ≈ 1.8023° — the cap the floor enforces
        for (const startLat of [89.95, -89.95]) {
            const b = wideBboxFromStart({ startLat, startLng: 0, maxKm: 10 });
            for (const v of [b.minLat, b.minLng, b.maxLat, b.maxLng]) {
                expect(Number.isFinite(v)).toBe(true);
            }
            // Without the floor these would be ≈ ±103°, not ≈ ±1.8°.
            expect(Math.abs(b.maxLng)).toBeLessThanOrEqual(flooredLngPad + 1e-9);
            expect(Math.abs(b.minLng)).toBeLessThanOrEqual(flooredLngPad + 1e-9);
            expect(b.minLat).toBeGreaterThanOrEqual(-90);
            expect(b.maxLat).toBeLessThanOrEqual(90);
        }
    });

    test('exact pole (±90°) yields a finite, in-range bbox — no Infinity from cos→0 (audit #3160)', () => {
        // cos(±90°·π/180) ≈ 6e-17 in IEEE754 (never exactly 0), so even unfloored
        // this stays finite — but pin the invariant: every corner is finite and
        // sits inside the valid lat/lng envelope after clamping.
        for (const startLat of [90, -90]) {
            const b = wideBboxFromStart({ startLat, startLng: 179.9, maxKm: 300 });
            for (const v of [b.minLat, b.minLng, b.maxLat, b.maxLng]) {
                expect(Number.isFinite(v)).toBe(true);
            }
            expect(b.minLat).toBeGreaterThanOrEqual(-90);
            expect(b.maxLat).toBeLessThanOrEqual(90);
            expect(b.minLng).toBeGreaterThanOrEqual(-180);
            expect(b.maxLng).toBeLessThanOrEqual(180);
        }
    });
});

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

    test('a rejecting Overpass fetch rejects every concurrent waiter with the same error, then clears inflight (audit #3157)', async () => {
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
        const { cache, fetchMock } = await loadFresh(tmpCacheFile());
        fetchMock.mockResolvedValue(WIDE_SET);

        const r = await cache.getJunctionsAnchored(CLIENT, start, 'default', requested);

        expect(r.cache).toBe('miss');
        expect(r.total).toBe(4);                                   // full stored set
        expect(r.points).toEqual([{ lat: 60.0, lng: 24.0 }, { lat: 60.5, lng: 24.5 }]);
        expect(fetchMock).toHaveBeenCalledTimes(1);
        // The fetch is issued against wideBboxFromStart(start), not `requested`.
        expect(fetchMock).toHaveBeenCalledWith(wideBboxFromStart(start), 'default');
    });

    test('a near-identical start hits the cache and re-filters to a narrower window', async () => {
        vi.useFakeTimers();
        const { cache, fetchMock } = await loadFresh(tmpCacheFile());
        fetchMock.mockResolvedValue(WIDE_SET);

        await cache.getJunctionsAnchored(CLIENT, start, 'default', requested);
        // 60.2004→"60.200", 24.4996→"24.500", ceil(49.7)=50 → same start key.
        const start2 = { startLat: 60.2004, startLng: 24.4996, maxKm: 49.7 };
        const narrow: Bbox = { minLat: 60.4, minLng: 24.4, maxLat: 60.6, maxLng: 24.6 };
        const r = await cache.getJunctionsAnchored(CLIENT, start2, 'default', narrow);

        expect(r.cache).toBe('hit');
        expect(fetchMock).toHaveBeenCalledTimes(1);                // no second fetch
        expect(r.total).toBe(4);
        expect(r.points).toEqual([{ lat: 60.5, lng: 24.5 }]);   // only this one in `narrow`
    });

    test('two concurrent anchored requests for the same start share one fetch', async () => {
        vi.useFakeTimers();
        const { cache, fetchMock } = await loadFresh(tmpCacheFile());
        let resolveFetch: (v: { lat: number; lng: number }[]) => void = () => {};
        fetchMock.mockReturnValue(new Promise(r => { resolveFetch = r; }));

        const p1 = cache.getJunctionsAnchored(CLIENT, start, 'default', requested);
        const p2 = cache.getJunctionsAnchored(CLIENT, start, 'default', requested);
        expect(fetchMock).toHaveBeenCalledTimes(1);

        resolveFetch(WIDE_SET);
        const [r1, r2] = await Promise.all([p1, p2]);

        expect(fetchMock).toHaveBeenCalledTimes(1);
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
        const { cache, fetchMock } = await loadFresh(tmpCacheFile());
        fetchMock.mockResolvedValue([NEAR, FAR]);

        const r = await cache.getJunctionsAnchored(CLIENT, start, 'winter', corridor);

        expect(r).toMatchObject({ cache: 'miss', points: [NEAR, FAR] });
        expect(fetchMock).toHaveBeenCalledTimes(1);
        // Rounded outward to 3 decimals: covers the corridor, and the cache
        // snapshot holds no edge from which a precise start could be derived.
        expect(fetchMock).toHaveBeenCalledWith(
            { minLat: 60.161, minLng: 24.923, maxLat: 60.243, maxLng: 25.085 }, 'winter');
    });

    test.each([
        ['south', { ...corridor, minLat: 60.1 }],
        ['west', { ...corridor, minLng: 24.8 }],
        ['north', { minLat: 60.16, minLng: 24.93, maxLat: 60.25, maxLng: 24.95 }],
        ['east', { minLat: 60.16, minLng: 24.93, maxLat: 60.18, maxLng: 25.1 }],
    ])('one edge past the box (%s) is enough to leave it', async (_edge, requested: Bbox) => {
        vi.useFakeTimers();
        const { cache, fetchMock } = await loadFresh(tmpCacheFile());
        fetchMock.mockResolvedValue([]);
        await cache.getJunctionsAnchored(CLIENT, start, 'default', requested);
        const fetched = fetchMock.mock.calls[0]![0] as Bbox;
        expect(fetched).not.toEqual(wideBboxFromStart(start));
        expect(fetched.minLat).toBeLessThanOrEqual(requested.minLat);
        expect(fetched.minLng).toBeLessThanOrEqual(requested.minLng);
        expect(fetched.maxLat).toBeGreaterThanOrEqual(requested.maxLat);
        expect(fetched.maxLng).toBeGreaterThanOrEqual(requested.maxLng);
    });

    test('the same corridor again is a cache hit, another road preset is not', async () => {
        vi.useFakeTimers();
        const { cache, fetchMock } = await loadFresh(tmpCacheFile());
        fetchMock.mockResolvedValue([NEAR, FAR]);
        await cache.getJunctionsAnchored(CLIENT, start, 'default', corridor);
        expect((await cache.getJunctionsAnchored(CLIENT, start, 'default', corridor)).cache).toBe('hit');
        expect((await cache.getJunctionsAnchored(CLIENT, start, 'winter', corridor)).cache).toBe('miss');
    });

    test.each(['tooLarge', 'incomplete'] as const)(
        'a corridor Overpass cannot answer (%s) falls back to the roads inside the budget', async kind => {
            vi.useFakeTimers();
            const fresh = await loadFresh(tmpCacheFile());
            const { cache, fetchMock } = fresh;
            fetchMock.mockRejectedValueOnce(fresh[kind]()).mockResolvedValueOnce([NEAR, OUTSIDE]);

            const r = await cache.getJunctionsAnchored(CLIENT, start, 'default', corridor);

            expect(r).toMatchObject({ points: [NEAR], total: 2 });
            expect(fetchMock).toHaveBeenCalledTimes(2);
            expect(fetchMock).toHaveBeenLastCalledWith(wideBboxFromStart(start), 'default');
        });

    test('any other failure is reported, not retried on the budget box', async () => {
        vi.useFakeTimers();
        const { cache, fetchMock } = await loadFresh(tmpCacheFile());
        fetchMock.mockRejectedValue(new Error('overpass exhausted'));
        await expect(cache.getJunctionsAnchored(CLIENT, start, 'default', corridor))
            .rejects.toThrow('overpass exhausted');
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });
});

// ── filterToBbox — boundary inclusivity (audit #3175) ────────────────────────
//
// filterToBbox keeps a point when:
//   j.lat >= minLat && j.lat <= maxLat && j.lng >= minLng && j.lng <= maxLng
// i.e. all FOUR edges are inclusive (>= on the mins, <= on the maxes), applied
// uniformly — no edge uses a strict comparison. The existing getJunctionsAnchored
// tests above only cover strictly-interior / strictly-exterior points, leaving the
// edge behaviour unpinned. These tests close that gap via getJunctionsAnchored
// (which returns filterToBbox(all, requested)): a point lying exactly on each edge,
// and on a corner, is KEPT; a point one small step outside any edge is DROPPED, so
// the boundary sits precisely on the edge rather than inside a tolerance band.
// (Confirmed against the source: inclusivity is consistent across all four edges —
// there is no off-by-one to encode here.)

describe('filterToBbox boundary inclusivity', () => {
    // `start` is irrelevant to the filtering: the fetch is mocked to return our
    // exact set regardless of the wide bbox, so only `requested` drives filterToBbox.
    const start = { startLat: 60.5, startLng: 24.5, maxKm: 50 };
    const requested: Bbox = { minLat: 60, minLng: 24, maxLat: 61, maxLng: 25 };

    test('points exactly on each edge (min/max lat, min/max lng) and on the corners are KEPT — every edge is inclusive', async () => {
        vi.useFakeTimers();
        const { cache, fetchMock } = await loadFresh(tmpCacheFile());
        const onBoundary = [
            { lat: 60, lng: 24.5 },   // exactly on the min-lat edge
            { lat: 61, lng: 24.5 },   // exactly on the max-lat edge
            { lat: 60.5, lng: 24 },   // exactly on the min-lng edge
            { lat: 60.5, lng: 25 },   // exactly on the max-lng edge
            { lat: 60, lng: 24 },     // min-lat / min-lng corner
            { lat: 61, lng: 25 },     // max-lat / max-lng corner
        ];
        fetchMock.mockResolvedValue(onBoundary);

        const r = await cache.getJunctionsAnchored(CLIENT, start, 'default', requested);

        // >= / <= on every edge → no on-edge point is filtered out.
        expect(r.points).toEqual(onBoundary);
        expect(r.total).toBe(6);
    });

    test('points one small step OUTSIDE each edge are DROPPED — the boundary is exactly on the edge, not a tolerance band', async () => {
        vi.useFakeTimers();
        const { cache, fetchMock } = await loadFresh(tmpCacheFile());
        const justOutside = [
            { lat: 59.9999, lng: 24.5 },  // just below min-lat → fails j.lat >= minLat
            { lat: 61.0001, lng: 24.5 },  // just above max-lat → fails j.lat <= maxLat
            { lat: 60.5, lng: 23.9999 },  // just left of min-lng → fails j.lng >= minLng
            { lat: 60.5, lng: 25.0001 },  // just right of max-lng → fails j.lng <= maxLng
        ];
        fetchMock.mockResolvedValue(justOutside);

        const r = await cache.getJunctionsAnchored(CLIENT, start, 'default', requested);

        // Each point fails exactly one comparison → all four are excluded.
        expect(r.points).toEqual([]);
        expect(r.total).toBe(4);   // the full set is still stored; only the window is empty
    });

    test('on-edge points survive alongside out-of-window points, preserving input order', async () => {
        vi.useFakeTimers();
        const { cache, fetchMock } = await loadFresh(tmpCacheFile());
        const mixed = [
            { lat: 60, lng: 24 },       // min corner → kept
            { lat: 62, lng: 24 },       // lat above max → dropped
            { lat: 61, lng: 25 },       // max corner → kept
            { lat: 60.5, lng: 26 },     // lng above max → dropped
        ];
        fetchMock.mockResolvedValue(mixed);

        const r = await cache.getJunctionsAnchored(CLIENT, start, 'default', requested);

        expect(r.points).toEqual([{ lat: 60, lng: 24 }, { lat: 61, lng: 25 }]);
        expect(r.total).toBe(4);
    });
});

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
        const { cache, fetchMock, log } = await loadFresh(file);

        await cache.loadCache();
        expect(cache.cacheSize()).toBe(1);
        expect(log).toHaveBeenCalledWith('INFO', expect.objectContaining({ event: 'cache_loaded', entries: 1 }));

        const r = await cache.getJunctions(CLIENT, BBOX, 'default');
        expect(r).toEqual({ cache: 'hit', points: [{ lat: 60.5, lng: 24.5 }] });
        expect(fetchMock).not.toHaveBeenCalled();
    });

    // Audit #3173: corrupt individual rows were stored as-is (a later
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
        vi.useRealTimers(); // exercise the real 200ms debounce + real fs write
        const file = tmpCacheFile();
        const { cache, fetchMock, log } = await loadFresh(file);
        fetchMock.mockResolvedValue([{ lat: 60.5, lng: 24.5 }]);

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

    test('the snapshot is owner-read/write only even when umask would allow 0644 (finding #12871)', async () => {
        vi.useRealTimers();
        const file = tmpCacheFile();
        // The suite default is already 0022. Pin it: a process umask of 0077
        // would hide a writeFile that forgot the mode.
        const prev = process.umask(0o022);
        try {
            const { cache, fetchMock } = await loadFresh(file);
            fetchMock.mockResolvedValue([{ lat: 60.5, lng: 24.5 }]);
            await cache.getJunctions(CLIENT, BBOX, 'default');
            await waitFor(() => existsSync(file));
            expect(statSync(file).mode & 0o777).toBe(0o600);
        } finally {
            process.umask(prev);
        }
    });

    test('a leftover world-readable tmp is tightened before it becomes the snapshot (finding #12871)', async () => {
        vi.useRealTimers();
        const file = tmpCacheFile();
        // writeFile's mode is applied only when the file is created. A tmp left
        // behind by a crash keeps its old mode unless saveCache chmods it.
        writeFileSync(file + '.tmp', '{}', { mode: 0o644 });
        const prev = process.umask(0o022);
        try {
            const { cache, fetchMock } = await loadFresh(file);
            fetchMock.mockResolvedValue([{ lat: 60.5, lng: 24.5 }]);
            await cache.getJunctions(CLIENT, BBOX, 'default');
            await waitFor(() => existsSync(file));
            expect(existsSync(file + '.tmp')).toBe(false);
            expect(statSync(file).mode & 0o777).toBe(0o600);
        } finally {
            process.umask(prev);
        }
    });
});

// ── TTL + max-entry cap — bounded store, no stale serving (audit) ─────────────
//
// Before this fix nothing ever deleted an entry: cachedAt was recorded but never
// read (stale OSM roads served forever) and distinct keys minted permanent
// entries without limit. These pin the three enforcement points — TTL on read,
// oldest-first eviction at the cap on insert, and pruning the loaded snapshot.

describe('TTL on read', () => {
    test('an entry past the TTL is treated as a miss and refetched, not served stale', async () => {
        vi.useFakeTimers();
        process.env.CACHE_TTL_MS = String(60_000);   // 60s TTL for the test
        const { cache, fetchMock } = await loadFresh(tmpCacheFile());
        fetchMock.mockResolvedValueOnce([{ lat: 60.5, lng: 24.5 }]);
        fetchMock.mockResolvedValueOnce([{ lat: 60.6, lng: 24.6 }]);

        expect((await cache.getJunctions(CLIENT, BBOX, 'default')).cache).toBe('miss');   // stored at t0
        expect((await cache.getJunctions(CLIENT, BBOX, 'default')).cache).toBe('hit');    // still within TTL

        vi.setSystemTime(Date.now() + 61_000);        // advance the clock past the TTL
        const afterTtl = await cache.getJunctions(CLIENT, BBOX, 'default');
        expect(afterTtl.cache).toBe('miss');          // expired → refetched, not served stale
        expect(afterTtl.points).toEqual([{ lat: 60.6, lng: 24.6 }]);  // the fresh fetch, not the old data
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    test('an expired entry is served fresh after the refetch, replacing the stale data', async () => {
        vi.useFakeTimers();
        process.env.CACHE_TTL_MS = String(60_000);
        const { cache, fetchMock } = await loadFresh(tmpCacheFile());
        fetchMock.mockResolvedValueOnce([{ lat: 60.1, lng: 24.1 }]);
        fetchMock.mockResolvedValueOnce([{ lat: 60.2, lng: 24.2 }]);

        await cache.getJunctions(CLIENT, BBOX, 'default');    // miss → first answer
        vi.setSystemTime(Date.now() + 61_000);
        await cache.getJunctions(CLIENT, BBOX, 'default');    // expired → refetch → second answer
        const next = await cache.getJunctions(CLIENT, BBOX, 'default');
        expect(next).toEqual({ cache: 'hit', points: [{ lat: 60.2, lng: 24.2 }] }); // fresh value now cached
    });
});

// ── Short TTL for empty results (idea #4016) ─────────────────────────────────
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
        const { cache, fetchMock } = await loadFresh(tmpCacheFile());

        const EMPTY = { minLat: 60, minLng: 24, maxLat: 61, maxLng: 25 };
        const FULL = { minLat: 62, minLng: 26, maxLat: 63, maxLng: 27 };
        fetchMock.mockResolvedValueOnce([]);                       // EMPTY, miss 1
        fetchMock.mockResolvedValueOnce([{ lat: 62.1, lng: 26.1 }]);     // FULL, miss 1
        fetchMock.mockResolvedValueOnce([{ lat: 60.2, lng: 24.2 }]);     // EMPTY, refetch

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
        const { cache, fetchMock } = await loadFresh(tmpCacheFile());
        fetchMock.mockResolvedValue([]);

        expect((await cache.getJunctions(CLIENT, BBOX, 'default')).cache).toBe('miss');
        expect((await cache.getJunctions(CLIENT, BBOX, 'default')).cache).toBe('hit');
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });
});

describe('max-entry cap (oldest-first eviction)', () => {
    test('inserting past the cap evicts the oldest entry by cachedAt, keeping newer ones', async () => {
        vi.useFakeTimers();
        process.env.CACHE_MAX_ENTRIES = '2';
        const { cache, fetchMock } = await loadFresh(tmpCacheFile());
        fetchMock.mockResolvedValue([{ lat: 1, lng: 1 }]);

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
        const { cache, fetchMock } = await loadFresh(tmpCacheFile());

        // 2 pts each: A then B → total 4 > 3 → evict A. Persistent mock so A's
        // later refetch (the miss assertion) still has a junctions array.
        fetchMock.mockResolvedValue([{ lat: 1, lng: 1 }, { lat: 1.1, lng: 1.1 }]);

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
        const { cache, fetchMock } = await loadFresh(tmpCacheFile());
        fetchMock.mockResolvedValue([{ lat: 1, lng: 1 }, { lat: 2, lng: 2 }, { lat: 3, lng: 3 }]);

        expect((await cache.getJunctions(CLIENT, A, 'default')).cache).toBe('miss');
        // Evicting the only entry would force every subsequent request to miss.
        expect((await cache.getJunctions(CLIENT, A, 'default')).cache).toBe('hit');
        expect(cache.cacheSize()).toBe(1);
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    test('two over-budget entries keep only the newest', async () => {
        vi.useFakeTimers();
        process.env.CACHE_MAX_POINTS = '3';
        const { cache, fetchMock } = await loadFresh(tmpCacheFile());
        fetchMock.mockResolvedValue([{ lat: 1, lng: 1 }, { lat: 2, lng: 2 }, { lat: 3, lng: 3 }, { lat: 4, lng: 4 }]); // 4 pts each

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
        const { cache, fetchMock } = await loadFresh(tmpCacheFile());
        fetchMock.mockResolvedValue([{ lat: 1, lng: 1 }]); // 1 pt each — entry cap binds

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
        vi.useRealTimers();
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
        vi.useRealTimers();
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
        vi.useRealTimers();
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
        // leak past this test into a later one's JSON.stringify save counter.
        await waitFor(() => Object.keys(JSON.parse(readFileSync(file, 'utf8'))).length === 1);
    });

    test('a snapshot fully within the TTL and cap is not pruned (no cache_pruned_on_load)', async () => {
        vi.useRealTimers();
        const file = tmpCacheFile();
        const key = 'c|60.000,24.000,61.000,25.000|default';
        writeFileSync(file, JSON.stringify({ [key]: { junctions: [{ lat: 60.5, lng: 24.5 }], cachedAt: Date.now() } }));
        const { cache, log } = await loadFresh(file);

        await cache.loadCache();

        expect(cache.cacheSize()).toBe(1);
        expect(log).not.toHaveBeenCalledWith('INFO', expect.objectContaining({ event: 'cache_pruned_on_load' }));
    });
});

// ── bumpAndSave — debounce + coalescing ─────────────────────────────────────

describe('bumpAndSave', () => {
    test('a burst of misses is debounced and coalesced into a single snapshot write', async () => {
        vi.useRealTimers();
        const file = tmpCacheFile();
        const { cache, fetchMock } = await loadFresh(file);
        fetchMock.mockResolvedValue([{ lat: 60.5, lng: 24.5 }]);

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
        vi.useRealTimers();
        const dir = tmpDir();
        const file = join(dir, 'cache.json');
        const { cache, fetchMock, log } = await loadFresh(file);
        fetchMock.mockResolvedValue([{ lat: 60.5, lng: 24.5 }]);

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
