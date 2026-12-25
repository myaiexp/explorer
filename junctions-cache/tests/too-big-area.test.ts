// @vitest-environment node
// getJunctionsAnchored when the budget box holds more roads than one Overpass answer
// may carry: a long walk in a city. The corridor the walk needs is far smaller.

import { describe, expect, test, vi, type Mock } from 'vitest';
import { wideBboxFromStart } from '../src/cache.js';
import type { Bbox } from '../src/overpass.js';
import { installIsolatedLifecycle, resetCacheModules, tmpCacheFile } from './helpers/isolated-app.js';

vi.mock('../src/overpass.js', async importOriginal => ({
    ...(await importOriginal<typeof import('../src/overpass.js')>()),
    fetchJunctionsFromOverpass: vi.fn(),
}));
vi.mock('../src/log.js', () => ({ log: vi.fn(), getRecentLogs: vi.fn() }));

installIsolatedLifecycle({ fakeTimers: true });

const CLIENT = '203.0.113.7';
const START = { startLat: 60.17, startLng: 24.94, maxKm: 20 };
const WIDE = wideBboxFromStart(START);
// Two corridors well inside START ± 20 km.
const EAST: Bbox = { minLat: 60.16, minLng: 24.93, maxLat: 60.18, maxLng: 25.05 };
const NORTH: Bbox = { minLat: 60.16, minLng: 24.93, maxLat: 60.25, maxLng: 24.95 };
const ROAD = { lat: 60.17, lng: 24.945 };
const HOUR_MS = 60 * 60 * 1000;

async function loadFresh() {
    return resetCacheModules(tmpCacheFile(), async () => {
        const overpass = await import('../src/overpass.js');
        const { getJunctionsAnchored } = await import('../src/cache.js');
        const { BodyTooLargeError } = await import('../src/lib/read-capped.js');
        const fetchMock = overpass.fetchJunctionsFromOverpass as unknown as Mock;
        fetchMock.mockReset();
        return {
            fetchMock,
            ask: (requested: Bbox, anchor = START, exclude: 'default' | 'winter' = 'default') =>
                getJunctionsAnchored(CLIENT, anchor, exclude, requested),
            errors: {
                tooLarge: () => new BodyTooLargeError('overpass', 40, 32),
                incomplete: () => new overpass.OverpassIncompleteError('Query timed out'),
            },
        };
    });
}

// Answers every box but the wide one.
function wideFails(fetchMock: Mock, error: () => Error): void {
    fetchMock.mockImplementation(async (box: Bbox) => {
        if (box.minLat === WIDE.minLat) throw error();
        return [ROAD];
    });
}
const wideFetches = (fetchMock: Mock) =>
    fetchMock.mock.calls.filter(([box]) => (box as Bbox).minLat === WIDE.minLat).length;

describe('a budget box too big for one answer', () => {
    test.each(['tooLarge', 'incomplete'] as const)('(%s) is answered from the corridor alone', async kind => {
        const { fetchMock, ask, errors } = await loadFresh();
        wideFails(fetchMock, errors[kind]);
        expect(await ask(EAST)).toMatchObject({ cache: 'miss', points: [ROAD] });
        expect(fetchMock.mock.calls.map(([box]) => box)).toEqual([WIDE, EAST]);
    });

    test('is not fetched again on the next re-roll', async () => {
        const { fetchMock, ask, errors } = await loadFresh();
        wideFails(fetchMock, errors.tooLarge);
        await ask(EAST);
        expect((await ask(NORTH)).points).toEqual([ROAD]);
        expect((await ask(EAST)).cache).toBe('hit');
        expect(wideFetches(fetchMock)).toBe(1);
    });

    test('is tried again after an hour', async () => {
        const { fetchMock, ask, errors } = await loadFresh();
        wideFails(fetchMock, errors.tooLarge);
        await ask(EAST);
        vi.setSystemTime(Date.now() + HOUR_MS + 1);
        await ask(NORTH);
        expect(wideFetches(fetchMock)).toBe(2);
    });

    test('says nothing about a smaller budget or another road preset', async () => {
        const { fetchMock, ask, errors } = await loadFresh();
        wideFails(fetchMock, errors.tooLarge);
        await ask(EAST);
        const smaller = { ...START, maxKm: 10 };
        await ask(EAST, smaller);
        expect(fetchMock).toHaveBeenLastCalledWith(wideBboxFromStart(smaller), 'default');
        await ask(EAST, START, 'winter');
        expect(wideFetches(fetchMock)).toBe(2);
    });

    test('with a corridor that is too big as well is reported, after one try of each', async () => {
        const { fetchMock, ask, errors } = await loadFresh();
        fetchMock.mockImplementation(async () => { throw errors.tooLarge(); });
        await expect(ask(EAST)).rejects.toThrow('too large');
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    test('that fails for any other reason is reported, not retried on the corridor', async () => {
        const { fetchMock, ask } = await loadFresh();
        fetchMock.mockRejectedValue(new Error('overpass exhausted'));
        await expect(ask(EAST)).rejects.toThrow('overpass exhausted');
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });
});
