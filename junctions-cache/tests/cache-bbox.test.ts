// @vitest-environment node
// Tests for the bbox geometry in junctions-cache/src/cache.ts — wideBboxFromStart and filterToBbox's edges.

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

    // Regression guard for the `Math.max(0.05, cos(lat))` floor.
    // The 89.99° tests above pin exact clamp values; these pin the *property* the
    // floor exists for. Mutation-killing: at 89.95° with startLng 0 (away from the
    // ±180 clamp) the floor caps lngPad at 10/(111·0.05) ≈ 1.8°, whereas dropping
    // the floor would let cos(89.95°)≈0.000873 inflate it to ≈103° — a near-global
    // strip. Asserting the bound therefore fails if the floor is removed (the
    // ±180 clamp can't mask it here, unlike at startLng 179.9).
    test('cos floor BOUNDS lng padding at high latitude instead of letting it explode', () => {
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

    test('exact pole (±90°) yields a finite, in-range bbox — no Infinity from cos→0', () => {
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

// ── filterToBbox — boundary inclusivity ────────────────────────
//
// filterToBbox keeps a point when:
//   j.lat >= minLat && j.lat <= maxLat && j.lng >= minLng && j.lng <= maxLng
// i.e. all FOUR edges are inclusive (>= on the mins, <= on the maxes), applied
// uniformly — no edge uses a strict comparison. The getJunctionsAnchored
// tests in cache-anchored.test.ts only cover strictly-interior / strictly-exterior points, leaving the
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
        const { cache, junctionsMock } = await loadFresh(tmpCacheFile());
        const onBoundary = [
            { lat: 60, lng: 24.5 },   // exactly on the min-lat edge
            { lat: 61, lng: 24.5 },   // exactly on the max-lat edge
            { lat: 60.5, lng: 24 },   // exactly on the min-lng edge
            { lat: 60.5, lng: 25 },   // exactly on the max-lng edge
            { lat: 60, lng: 24 },     // min-lat / min-lng corner
            { lat: 61, lng: 25 },     // max-lat / max-lng corner
        ];
        junctionsMock.mockResolvedValue(onBoundary);

        const r = await cache.getJunctionsAnchored(CLIENT, start, 'default', requested);

        // >= / <= on every edge → no on-edge point is filtered out.
        expect(r.points).toEqual(onBoundary);
        expect(r.total).toBe(6);
    });

    test('points one small step OUTSIDE each edge are DROPPED — the boundary is exactly on the edge, not a tolerance band', async () => {
        vi.useFakeTimers();
        const { cache, junctionsMock } = await loadFresh(tmpCacheFile());
        const justOutside = [
            { lat: 59.9999, lng: 24.5 },  // just below min-lat → fails j.lat >= minLat
            { lat: 61.0001, lng: 24.5 },  // just above max-lat → fails j.lat <= maxLat
            { lat: 60.5, lng: 23.9999 },  // just left of min-lng → fails j.lng >= minLng
            { lat: 60.5, lng: 25.0001 },  // just right of max-lng → fails j.lng <= maxLng
        ];
        junctionsMock.mockResolvedValue(justOutside);

        const r = await cache.getJunctionsAnchored(CLIENT, start, 'default', requested);

        // Each point fails exactly one comparison → all four are excluded.
        expect(r.points).toEqual([]);
        expect(r.total).toBe(4);   // the full set is still stored; only the window is empty
    });

    test('on-edge points survive alongside out-of-window points, preserving input order', async () => {
        vi.useFakeTimers();
        const { cache, junctionsMock } = await loadFresh(tmpCacheFile());
        const mixed = [
            { lat: 60, lng: 24 },       // min corner → kept
            { lat: 62, lng: 24 },       // lat above max → dropped
            { lat: 61, lng: 25 },       // max corner → kept
            { lat: 60.5, lng: 26 },     // lng above max → dropped
        ];
        junctionsMock.mockResolvedValue(mixed);

        const r = await cache.getJunctionsAnchored(CLIENT, start, 'default', requested);

        expect(r.points).toEqual([{ lat: 60, lng: 24 }, { lat: 61, lng: 25 }]);
        expect(r.total).toBe(4);
    });
});
