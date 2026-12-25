// @vitest-environment node
// POST /roads — the road candidate-pool endpoint: its wire contract, the exclude preset and its request guards.

import { describe, test, expect, vi } from 'vitest';
import { installIsolatedLifecycle, post } from './helpers/isolated-app.js';
import { loadServer } from './helpers/lookup-routes.js';
import { POOL_CAP, haversineKm } from '../src/lib/pool.js';
import { HIGHWAY_EXCLUDE } from '../src/overpass.js';
import {
    ANCHOR,
    START,
    firstQuery,
    node,
    spread,
    way,
} from './helpers/pool-routes-fixtures.js';

// importOriginal keeps HIGHWAY_EXCLUDE real.
vi.mock('../src/overpass.js', async importOriginal => ({
    ...(await importOriginal<typeof import('../src/overpass.js')>()),
    runOverpassQuery: vi.fn(),
    fetchJunctionsFromOverpass: vi.fn(),
}));
vi.mock('../src/log.js', () => ({ log: vi.fn(), getRecentLogs: vi.fn() }));

installIsolatedLifecycle({ fakeTimers: true });

describe('POST /roads', () => {
    test('returns way centroids in the annulus, capped at POOL_CAP', async () => {
        const { fetch, queryMock } = await loadServer();
        queryMock.mockResolvedValue([...spread(50, 1.5, 4.5, way), way(8), node(2)]);
        const { status, body } = await post(fetch, '/roads', ANCHOR);
        expect(status).toBe(200);
        // Nodes are not road candidates, and the 8 km way is past maxKm.
        expect(body.total).toBe(50);
        expect(body.count).toBe(POOL_CAP);
        for (const p of body.candidates) {
            const d = haversineKm(START.startLat, START.startLng, p.lat, p.lng);
            expect(d).toBeGreaterThanOrEqual(1);
            expect(d).toBeLessThanOrEqual(5);
        }
    });

    test('the winter exclude preset reaches the query', async () => {
        const { fetch, queryMock } = await loadServer();
        queryMock.mockResolvedValue([]);
        await post(fetch, '/roads', { ...ANCHOR, exclude: 'winter' });
        const query = firstQuery(queryMock);
        expect(query).toContain(`["highway"!~"${HIGHWAY_EXCLUDE.winter}"]`);
    });

    test('an Overpass failure → 502 with the busy message', async () => {
        const { fetch, queryMock } = await loadServer();
        queryMock.mockRejectedValue(new Error('overpass exhausted'));
        const { status, body } = await post(fetch, '/roads', ANCHOR);
        expect(status).toBe(502);
        expect(body.error).toBe('POI search is busy. Please try again.');
    });

    test('startLat on the query string → 400 (coords belong in the body)', async () => {
        const { fetch, queryMock } = await loadServer();
        const { status, body } = await post(fetch, '/roads?startLat=60.2', ANCHOR);
        expect(status).toBe(400);
        expect(body.error).toMatch(/POST body/);
        expect(queryMock).not.toHaveBeenCalled();
    });

    test('invalid JSON → 400 and no Overpass call', async () => {
        const { fetch, queryMock } = await loadServer();
        const { status, body } = await post(fetch, '/roads', null, { raw: '{' });
        expect(status).toBe(400);
        expect(body.error).toMatch(/invalid JSON/);
        expect(queryMock).not.toHaveBeenCalled();
    });

    test('an out-of-range startLat → 400 and no Overpass call', async () => {
        const { fetch, queryMock } = await loadServer();
        const { status, body } = await post(fetch, '/roads', { ...ANCHOR, startLat: 99 });
        expect(status).toBe(400);
        expect(body.error).toMatch(/out of range/);
        expect(queryMock).not.toHaveBeenCalled();
    });

    test('an unknown exclude preset → 400 and no Overpass call', async () => {
        const { fetch, queryMock } = await loadServer();
        const { status, body } = await post(fetch, '/roads', { ...ANCHOR, exclude: 'summer' });
        expect(status).toBe(400);
        expect(body.error).toMatch(/exclude must be/);
        expect(queryMock).not.toHaveBeenCalled();
    });
});
