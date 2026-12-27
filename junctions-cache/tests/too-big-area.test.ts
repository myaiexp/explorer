// @vitest-environment node
// getJunctionsAnchored when the budget box holds more roads than one Overpass answer
// may carry: a long walk in a city. The corridor the walk needs is far smaller.

import { describe, expect, test, vi, type Mock } from 'vitest';
import { wideBboxFromStart } from '../src/cache.js';
import type { Bbox } from '../src/overpass.js';
import { installIsolatedLifecycle, tmpCacheFile } from './helpers/isolated-app.js';
import { CLIENT, loadFresh } from './helpers/cache-fixtures.js';

vi.mock('../src/overpass.js', async importOriginal => ({
    ...(await importOriginal<typeof import('../src/overpass.js')>()),
    fetchJunctionsFromOverpass: vi.fn(),
}));
vi.mock('../src/log.js', () => ({ log: vi.fn(), getRecentLogs: vi.fn() }));

installIsolatedLifecycle({ fakeTimers: true });

const START = { startLat: 60.17, startLng: 24.94, maxKm: 20 };
const WIDE = wideBboxFromStart(START);
// Two corridors well inside START ± 20 km.
const EAST: Bbox = { minLat: 60.16, minLng: 24.93, maxLat: 60.18, maxLng: 25.05 };
const NORTH: Bbox = { minLat: 60.16, minLng: 24.93, maxLat: 60.25, maxLng: 24.95 };
const ROAD = { lat: 60.17, lng: 24.945 };
const HOUR_MS = 60 * 60 * 1000;

async function setup() {
    const { cache, junctionsMock, tooLarge, incomplete } = await loadFresh(tmpCacheFile());
    junctionsMock.mockReset();
    return {
        junctionsMock,
        ask: (requested: Bbox, anchor = START, exclude: 'default' | 'winter' = 'default') =>
            cache.getJunctionsAnchored(CLIENT, anchor, exclude, requested),
        errors: { tooLarge, incomplete },
    };
}

// Answers every box but the wide one.
function wideFails(junctionsMock: Mock, error: () => Error): void {
    junctionsMock.mockImplementation(async (box: Bbox) => {
        if (box.minLat === WIDE.minLat) throw error();
        return [ROAD];
    });
}
const wideFetches = (junctionsMock: Mock) =>
    junctionsMock.mock.calls.filter(([box]) => (box as Bbox).minLat === WIDE.minLat).length;

describe('a budget box too big for one answer', () => {
    test.each(['tooLarge', 'incomplete'] as const)('(%s) is answered from the corridor alone', async kind => {
        const { junctionsMock, ask, errors } = await setup();
        wideFails(junctionsMock, errors[kind]);
        expect(await ask(EAST)).toMatchObject({ cache: 'miss', points: [ROAD] });
        expect(junctionsMock.mock.calls.map(([box]) => box)).toEqual([WIDE, EAST]);
    });

    test('is not fetched again on the next re-roll', async () => {
        const { junctionsMock, ask, errors } = await setup();
        wideFails(junctionsMock, errors.tooLarge);
        await ask(EAST);
        expect((await ask(NORTH)).points).toEqual([ROAD]);
        expect((await ask(EAST)).cache).toBe('hit');
        expect(wideFetches(junctionsMock)).toBe(1);
    });

    test('is tried again after an hour', async () => {
        const { junctionsMock, ask, errors } = await setup();
        wideFails(junctionsMock, errors.tooLarge);
        await ask(EAST);
        vi.setSystemTime(Date.now() + HOUR_MS + 1);
        await ask(NORTH);
        expect(wideFetches(junctionsMock)).toBe(2);
    });

    test('says nothing about a smaller budget or another road preset', async () => {
        const { junctionsMock, ask, errors } = await setup();
        wideFails(junctionsMock, errors.tooLarge);
        await ask(EAST);
        const smaller = { ...START, maxKm: 10 };
        await ask(EAST, smaller);
        expect(junctionsMock).toHaveBeenLastCalledWith(wideBboxFromStart(smaller), 'default');
        await ask(EAST, START, 'winter');
        expect(wideFetches(junctionsMock)).toBe(2);
    });

    test('with a corridor that is too big as well is reported, after one try of each', async () => {
        const { junctionsMock, ask, errors } = await setup();
        const error = errors.tooLarge();
        junctionsMock.mockRejectedValue(error);
        // toBe: rejects.toThrow('too large') also passes on a rejection with undefined.
        await expect(ask(EAST)).rejects.toBe(error);
        expect(junctionsMock).toHaveBeenCalledTimes(2);
    });

    test('that fails for any other reason is reported, not retried on the corridor', async () => {
        const { junctionsMock, ask } = await setup();
        junctionsMock.mockRejectedValue(new Error('overpass exhausted'));
        await expect(ask(EAST)).rejects.toThrow('overpass exhausted');
        expect(junctionsMock).toHaveBeenCalledTimes(1);
    });
});
