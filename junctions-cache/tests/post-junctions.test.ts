// @vitest-environment node
// POST /junctions — start-anchored lookups travel in the JSON body so the
// request line (and therefore nginx access logs) never carries home coords.
// GET query-string anchors are refused in server.test.ts;
// this file covers the POST contract: JSON parse, number coercion, the same
// bbox/anchor validation as GET used to apply, lookup, and the shared
// per-IP rate limit.

import { describe, test, expect, vi, type Mock } from 'vitest';
import { expectBudget, installIsolatedLifecycle, loadServer as loadIsolatedServer, post } from './helpers/isolated-app.js';

vi.mock('../src/overpass.js', () => ({ fetchJunctionsFromOverpass: vi.fn() }));
vi.mock('../src/log.js', () => ({ log: vi.fn(), getRecentLogs: vi.fn() }));

async function loadServer() {
    return loadIsolatedServer(async () => {
        const overpass = await import('../src/overpass.js');
        return {
            junctionsMock: overpass.fetchJunctionsFromOverpass as unknown as Mock,
        };
    }, 'jpost-');
}

installIsolatedLifecycle({ fakeTimers: true });

const OK_BBOX = '60,24,60.5,24.5';
const ANCHOR = { startLat: 60.2, startLng: 24.2, maxKm: 10 };

describe('POST /junctions — JSON + bbox', () => {
    test('invalid JSON → 400', async () => {
        const { fetch, junctionsMock } = await loadServer();
        const { status, body } = await post(fetch, '/junctions', null, { raw: '{not json' });
        expect(status).toBe(400);
        expect(body.error).toMatch(/invalid JSON/);
        expect(junctionsMock).not.toHaveBeenCalled();
    });

    test('a body over 16k is 413 before JSON.parse', async () => {
        const { fetch, junctionsMock } = await loadServer();
        const fat = { bbox: OK_BBOX, pad: 'x'.repeat(20_000) };
        const { status, body } = await post(fetch, '/junctions', fat);
        expect(status).toBe(413);
        expect(body.error).toMatch(/too large/);
        expect(junctionsMock).not.toHaveBeenCalled();
    });

    test('non-object JSON → 400 body must be a JSON object', async () => {
        const { fetch } = await loadServer();
        const { status, body } = await post(fetch, '/junctions', [OK_BBOX]);
        expect(status).toBe(400);
        expect(body.error).toMatch(/JSON object/);
    });

    test('missing bbox → 400', async () => {
        const { fetch } = await loadServer();
        const { status, body } = await post(fetch, '/junctions', ANCHOR);
        expect(status).toBe(400);
        expect(body.error).toBe('missing bbox');
    });

    test('bbox-only body is legacy mode (no total)', async () => {
        const { fetch, junctionsMock } = await loadServer();
        junctionsMock.mockResolvedValue([{ lat: 60.2, lng: 24.2 }]);
        const { status, body } = await post(fetch, '/junctions', { bbox: OK_BBOX });
        expect(status).toBe(200);
        expect(junctionsMock).toHaveBeenCalledTimes(1);
        expect(body.total).toBeUndefined();
    });
});

describe('POST /junctions — start-anchored', () => {
    test('JSON numbers for start/radius take the anchored path (carries total)', async () => {
        const { fetch, junctionsMock } = await loadServer();
        junctionsMock.mockResolvedValue([{ lat: 60.2, lng: 24.2 }]);
        const { status, body } = await post(fetch, '/junctions', { bbox: OK_BBOX, ...ANCHOR });
        expect(status).toBe(200);
        expect(typeof body.total).toBe('number');
        expect(junctionsMock).toHaveBeenCalledTimes(1);
    });

    test('string start/radius are accepted the same way', async () => {
        const { fetch, junctionsMock } = await loadServer();
        junctionsMock.mockResolvedValue([{ lat: 60.2, lng: 24.2 }]);
        const { status, body } = await post(fetch, '/junctions', {
            bbox: OK_BBOX,
            startLat: '60.2',
            startLng: '24.2',
            maxKm: '10',
        });
        expect(status).toBe(200);
        expect(typeof body.total).toBe('number');
    });

    test('maxKm = 50 (boundary) is accepted', async () => {
        const { fetch, junctionsMock } = await loadServer();
        junctionsMock.mockResolvedValue([{ lat: 60.2, lng: 24.2 }]);
        const { status, body } = await post(fetch, '/junctions', { bbox: OK_BBOX, ...ANCHOR, maxKm: 50 });
        expect(status).toBe(200);
        expect(typeof body.total).toBe('number');
    });

    test('maxKm = 50.001 → 400', async () => {
        const { fetch } = await loadServer();
        const { status, body } = await post(fetch, '/junctions', { bbox: OK_BBOX, ...ANCHOR, maxKm: 50.001 });
        expect(status).toBe(400);
        expect(body.error).toMatch(/maxKm must be in/);
    });

    test('startLat out of range → 400', async () => {
        const { fetch } = await loadServer();
        const { status, body } = await post(fetch, '/junctions', { bbox: OK_BBOX, ...ANCHOR, startLat: 91 });
        expect(status).toBe(400);
        expect(body.error).toMatch(/startLat\/startLng out of range/);
    });

    test('only startLat in the body → 400 incomplete anchor', async () => {
        const { fetch, junctionsMock } = await loadServer();
        const { status, body } = await post(fetch, '/junctions', { bbox: OK_BBOX, startLat: 60.2 });
        expect(status).toBe(400);
        expect(body.error).toMatch(/incomplete anchor/);
        expect(body.error).toMatch(/startLng/);
        expect(junctionsMock).not.toHaveBeenCalled();
    });

    test('anchored Overpass failure → 502', async () => {
        const { fetch, junctionsMock } = await loadServer();
        junctionsMock.mockRejectedValue(new Error('overpass exhausted'));
        const { status, body } = await post(fetch, '/junctions', { bbox: OK_BBOX, ...ANCHOR });
        expect(status).toBe(502);
        expect(body.error).toBe('POI search is busy. Please try again.');
    });

    test('query-string start params on POST are still refused', async () => {
        const { fetch, junctionsMock } = await loadServer();
        const { status, body } = await post(
            fetch,
            '/junctions?startLat=60.2&startLng=24.2&maxKm=10',
            { bbox: OK_BBOX },
        );
        expect(status).toBe(400);
        expect(body.error).toMatch(/POST body/);
        expect(junctionsMock).not.toHaveBeenCalled();
    });
});

describe('POST /junctions — rate limit shares the GET bucket', () => {
    test('60 requests of either method spend it: the next POST and the next GET both 429', async () => {
        const { fetch, junctionsMock } = await loadServer();
        junctionsMock.mockResolvedValue([{ lat: 60.2, lng: 24.2 }]);
        const sendPost = () => post(fetch, '/junctions', { bbox: OK_BBOX });
        const sendGet = () => fetch(new Request(`http://localhost/junctions?bbox=${OK_BBOX}`));

        // Alternating, so request 61 is a POST that has sent only 30 of its own.
        await expectBudget(60, (i) => (i % 2 === 0 ? sendPost() : sendGet()));
        expect((await sendGet()).status).toBe(429);
    });
});

describe('POST /junctions — malformed numbers', () => {
    test('a start with trailing junk → 400, not a lookup at the truncated number', async () => {
        const { fetch, junctionsMock } = await loadServer();
        const { status, body } = await post(fetch, '/junctions', { bbox: OK_BBOX, ...ANCHOR, startLat: '60abc' });
        expect(status).toBe(400);
        expect(body.error).toBe('invalid startLat/startLng/maxKm');
        expect(junctionsMock).not.toHaveBeenCalled();
    });
});
