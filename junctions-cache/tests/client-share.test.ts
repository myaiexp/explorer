// @vitest-environment node
// One client's share of the Overpass slots and queue, over HTTP: a client that
// floods distinct lookups is refused with 429 and never blocks another client.

import { describe, test, expect, vi, type Mock } from 'vitest';
import { cacheOutcomes, installIsolatedLifecycle, loadServer as loadIsolatedServer, post } from './helpers/isolated-app.js';
import type { OverpassElement } from '../src/overpass.js';

vi.mock('../src/overpass.js', async importOriginal => ({
    ...(await importOriginal<typeof import('../src/overpass.js')>()),
    runOverpassQuery: vi.fn(),
    fetchJunctionsFromOverpass: vi.fn(),
}));
vi.mock('../src/log.js', () => ({ log: vi.fn(), getRecentLogs: vi.fn() }));

async function loadServer() {
    return loadIsolatedServer(async () => {
        const overpass = await import('../src/overpass.js');
        const logMod = await import('../src/log.js');
        return {
            queryMock: overpass.runOverpassQuery as unknown as Mock,
            junctionsMock: overpass.fetchJunctionsFromOverpass as unknown as Mock,
            logMock: logMod.log as unknown as Mock,
        };
    }, 'jshare-');
}

installIsolatedLifecycle({ fakeTimers: true });

const FLOODER = '203.0.113.7';
const WALKER = '198.51.100.20';
const PER_CLIENT = 4;

// A start of its own per index, so no two requests share a cache key.
function poolBody(i: number) {
    return { startLat: 60 + i * 0.01, startLng: 24, minKm: 1, maxKm: 5 };
}
const settle = () => vi.advanceTimersByTimeAsync(0);

type Reply = { status: number; body: any };

describe('a client flooding distinct lookups', () => {
    // Every Overpass call hangs until the test releases it.
    async function flooded(count: number, clientOf: (i: number) => string = () => FLOODER) {
        const server = await loadServer();
        const release: Array<() => void> = [];
        const hang = <T>(value: T) => () => new Promise<T>(resolve => { release.push(() => resolve(value)); });
        server.queryMock.mockImplementation(hang<OverpassElement[]>([]));
        server.junctionsMock.mockImplementation(hang([]));
        const replies: Reply[] = [];
        const requests = Array.from({ length: count }, (_, i) =>
            post(server.fetch, '/roads', poolBody(i), { client: clientOf(i) }).then(r => { replies.push(r); }));
        await settle();
        const drain = async () => {
            while (release.length) {
                release.splice(0).forEach(r => r());
                await settle();
            }
            await Promise.all(requests);
        };
        return { ...server, replies, drain };
    }

    test('is refused with 429 past its share, and the refusal never reaches Overpass', async () => {
        const { replies, drain, logMock } = await flooded(30);
        expect(replies.map(r => r.status)).toEqual(Array(30 - PER_CLIENT).fill(429));
        expect(replies[0]!.body.error).toMatch(/too many lookups/i);
        const refusals = logMock.mock.calls.filter(c => c[1].event === 'pool_lookup_refused');
        expect(refusals).toHaveLength(30 - PER_CLIENT);
        expect(JSON.stringify(refusals)).not.toContain(FLOODER);
        await drain();
        expect(replies.filter(r => r.status === 200)).toHaveLength(PER_CLIENT);
    });

    // Seven /64s with four lookups each would otherwise fill all 26 places.
    test('has one share across every /64 of its IPv6 /48, and leaves another /48 its own', async () => {
        const { fetch, queryMock, replies, drain } = await flooded(28, i => `2001:db8:7:${(i % 7) + 1}::1`);
        expect(replies.map(r => r.status)).toEqual(Array(28 - PER_CLIENT).fill(429));
        queryMock.mockResolvedValue([]);
        const neighbour = await Promise.race([
            post(fetch, '/roads', poolBody(500), { client: '2001:db8:8:1::1' }),
            settle().then(() => 'still waiting' as const),
        ]);
        expect(neighbour).toMatchObject({ status: 200 });
        await drain();
    });

    test('leaves a slot free, so another client\'s miss runs at once', async () => {
        const { fetch, queryMock, drain } = await flooded(30);
        queryMock.mockResolvedValue([]);
        const walker = await Promise.race([
            post(fetch, '/pois', { ...poolBody(500), types: ['park'] }, { client: WALKER }),
            settle().then(() => 'still waiting' as const),
        ]);
        expect(walker).toMatchObject({ status: 200 });
        await drain();
    });

    test('has one share across /pois, /roads and /junctions', async () => {
        const { fetch, drain } = await flooded(PER_CLIENT);
        const { startLat, startLng, maxKm } = poolBody(600);
        const pois = await post(fetch, '/pois', { ...poolBody(600), types: ['park'] }, { client: FLOODER });
        const anchored = await post(fetch, '/junctions',
            { bbox: '66,24,66.1,24.1', startLat, startLng, maxKm }, { client: FLOODER });
        const bbox = await post(fetch, '/junctions', { bbox: '66,24,66.1,24.1' }, { client: FLOODER });
        expect([pois.status, anchored.status, bbox.status]).toEqual([429, 429, 429]);
        await drain();
    });

    test('still gets cache hits, and may join a lookup already in flight', async () => {
        const { fetch, queryMock, logMock, drain } = await flooded(0);
        queryMock.mockResolvedValueOnce([]);
        await post(fetch, '/roads', poolBody(700), { client: FLOODER });
        const flood = Array.from({ length: PER_CLIENT }, (_, i) =>
            post(fetch, '/roads', poolBody(i), { client: FLOODER }));
        await settle();
        const joined = post(fetch, '/roads', poolBody(0), { client: FLOODER });
        const hit = await post(fetch, '/roads', poolBody(700), { client: FLOODER });
        expect(hit.status).toBe(200);
        expect(cacheOutcomes(logMock)).toEqual(['miss', 'hit']);
        await drain();
        expect((await joined).status).toBe(200);
        expect(cacheOutcomes(logMock)).toContain('coalesced');
        expect((await Promise.all(flood)).map(r => r.status)).toEqual(Array(PER_CLIENT).fill(200));
    });

    test('gets its share back once its lookups finish', async () => {
        const { fetch, queryMock, drain } = await flooded(30);
        await drain();
        queryMock.mockResolvedValue([]);
        const again = await post(fetch, '/roads', poolBody(800), { client: FLOODER });
        expect(again.status).toBe(200);
    });
});
