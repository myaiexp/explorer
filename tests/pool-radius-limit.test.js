// @vitest-environment node
/**
 * Tests for the 50 km radius limit the junctions-cache service puts on a pool
 * request. The form allows a 100 km walk, so overpass.js has to keep its requests
 * inside the limit; the service answers 400 to anything past it.
 */
import { describe, test, expect, beforeAll, afterEach, vi } from 'vitest';
import { loadScripts } from './helpers/load.js';
import { jsonResponse, installCannedFetch, requestOf } from './helpers/fetch-stub.js';
import { MAX_RADIUS_KM } from '../junctions-cache/src/lib/parse-request.ts';

beforeAll(() => {
    loadScripts('overpass');
});

afterEach(() => {
    vi.unstubAllGlobals();
});

const poolFetch = () => installCannedFetch(jsonResponse({ candidates: [{ lat: 62.1, lng: 25.1 }] }));

test('the client and the service agree on the limit', () => {
    expect(globalThis.MAX_SERVICE_RADIUS_KM).toBe(MAX_RADIUS_KM);
});

describe.each([
    ['fetchPOIsInRadius', (minKm, maxKm) => globalThis.fetchPOIsInRadius(62, 25, minKm, maxKm, 'all')],
    ['fetchRoadsInRadius', (minKm, maxKm) => globalThis.fetchRoadsInRadius(62, 25, minKm, maxKm)],
])('%s', (_name, fetchPool) => {
    test('a radius past the limit is searched up to the limit', async () => {
        const f = poolFetch();
        const pool = await fetchPool(10, 76.9);
        expect(requestOf(f).body).toMatchObject({ minKm: 10, maxKm: MAX_RADIUS_KM });
        expect(pool).toHaveLength(1);
    });

    test('a radius inside the limit is sent as it is', async () => {
        const f = poolFetch();
        await fetchPool(0, 49.5);
        expect(requestOf(f).body.maxKm).toBe(49.5);
    });

    // The service refuses an empty annulus too.
    test.each([MAX_RADIUS_KM, 60])('a minimum of %s km finds nothing, without a request', async (minKm) => {
        const f = poolFetch();
        expect(await fetchPool(minKm, 76.9)).toEqual([]);
        expect(f).not.toHaveBeenCalled();
    });
});
