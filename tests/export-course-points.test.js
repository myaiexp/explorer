// @vitest-environment jsdom
/**
 * Tests for where export.js puts turn cues along the exported course, with the
 * real encoder loaded. export.test.js stubs it, so it cannot see a cue placed on
 * the wrong pass of a street the route uses twice.
 */
import { describe, test, expect, beforeEach, vi } from 'vitest';
import { loadScripts } from './helpers/load.js';
import { installDownloadStub } from './helpers/download-stub.js';
import { installToastStubs } from './helpers/toast-stubs.js';

loadScripts('export', 'fit-encoder', 'fit-course-points');

// Points up a straight street, 1.1 km apart.
const [A, B, C, D] = [60.10, 60.11, 60.12, 60.13].map((lat) => [lat, 24.90]);
const HOP_M = globalThis.haversineM(...A, ...B);

const step = (type, modifier, [lat, lng], hops) => ({
    name: `${type} ${modifier}`, distance: hops * HOP_M,
    maneuver: { type, modifier, location: [lng, lat] },
});

async function exportedCues(session) {
    globalThis.getCurrentSession = () => ({ destName: 'Park', ...session });
    const encode = vi.spyOn(globalThis.FitEncoder, 'encodeCourse');
    await confirmFITExport();
    return encode.mock.calls[0][0].coursePoints.map((cue) => [cue.name, cue.index]);
}

let download;

beforeEach(() => {
    vi.restoreAllMocks();
    installToastStubs();
    document.body.innerHTML = '<div id="fitModal"></div>';
    globalThis.fetchElevations = vi.fn(() => Promise.resolve(null));
    download = installDownloadStub();
});

describe('turn cues on a round trip that comes back along the same street', () => {
    test('each leg keeps its own turn at the shared corner', async () => {
        expect(await exportedCues({
            routeCoords: [A, B, C],
            routeSteps: [step('depart', '', A, 1), step('turn', 'left', B, 1), step('arrive', '', C, 0)],
            returnRouteCoords: [C, B, A],
            returnRouteSteps: [step('depart', '', C, 1), step('turn', 'right', B, 1), step('arrive', '', A, 0)],
        })).toEqual([['turn left', 1], ['turn right', 3]]);
    });

    test('a return leg that starts away from the outbound end is not shifted', async () => {
        expect(await exportedCues({
            routeCoords: [A, B, C],
            routeSteps: [],
            returnRouteCoords: [D, B, A],
            returnRouteSteps: [step('depart', '', D, 2), step('turn', 'right', B, 1), step('arrive', '', A, 0)],
        })).toEqual([['turn right', 4]]);
    });

    test('a return leg alone is placed from the start of the course', async () => {
        expect(await exportedCues({
            routeCoords: null,
            routeSteps: null,
            returnRouteCoords: [C, B, A],
            returnRouteSteps: [step('depart', '', C, 1), step('turn', 'right', B, 1), step('arrive', '', A, 0)],
        })).toEqual([['turn right', 1]]);
    });
});

test('a one-way walk, which has no return leg at all, is exported with its own cues', async () => {
    expect(await exportedCues({
        routeCoords: [A, B, C],
        routeSteps: [step('depart', '', A, 1), step('turn', 'left', B, 1), step('arrive', '', C, 0)],
        returnRouteCoords: null,
        returnRouteSteps: null,
    })).toEqual([['turn left', 1]]);
    expect(download.name).toBe('park.fit');
});
