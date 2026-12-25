// Shared setup for the destination-resolve.js suites — load and collaborator fakes.
/**
 * destination-resolve.js is a non-module browser script, loaded via load.js's
 * loadScripts('destination-resolve'); its explicit globalThis assignments expose
 * the pipeline functions. Its cross-file dependencies are resolved from
 * globalThis at call time — exactly as in the browser. loopScore is the real
 * one, from loop-quality.js; the others (rankByNovelty,
 * generateRandomPointAnnulus, capPool, screenCandidates, screeningTableFn,
 * fetchRoadsInRadius, fetchPOIsInRadius, buildJunctionLoop, buildRouteForMode,
 * POI_TYPES) are fakes installed on globalThis before each test, and
 * OVERLAP_BAD_THRESHOLD is pinned to its real value. The module has no
 * SCRIPT_DEPS entry, which would load the real sources over the fakes.
 * rankByNovelty is faked as identity, making pickMostNovelDestination return the
 * pool's first element deterministically.
 */

import { beforeAll, beforeEach, vi } from 'vitest';
import { loadScripts } from './load.js';

// POI catalog fake — two keys so poi vs any_poi key/label logic is exercised.
// The `filter` values are kept deliberately: the catalog still carries them (to
// describe the dropdown), and destination-resolve.test.js proves they are NOT
// what reaches fetchPOIsInRadius. The service takes catalog keys only.
const POI_TYPES = [
    { label: 'park', key: 'park', filter: '["leisure"="park"]' },
    { label: 'cafe', key: 'cafe', filter: '["amenity"="cafe"]' },
];

/** Call once at a suite's top level. */
export function installDestinationResolveSuite() {
    beforeAll(() => {
        // loop-quality is loaded for REAL, not faked: findBestLoop ranks candidates
        // with its loopScore, so a stub would rank nothing and the ranking tests in
        // best-loop.test.js would pass against a fiction. It is pure (no DOM, no
        // network) and supplies OVERLAP_BAD_THRESHOLD too — beforeEach re-pins that
        // to the same 0.4 so the threshold the tests reason about is written here.
        loadScripts('loop-quality', 'destination-resolve');
    });

    beforeEach(() => {
        // Identity ranking → pickMostNovelDestination returns pool[0], findBestLoop
        // iterates the pool in order.
        globalThis.rankByNovelty = vi.fn((arr) => arr);
        globalThis.generateRandomPointAnnulus = vi.fn(() => ({ lat: 60, lng: 24, random: true }));
        globalThis.capPool = vi.fn((arr) => arr);
        globalThis.screenCandidates = vi.fn();
        globalThis.screeningTableFn = vi.fn();
        globalThis.fetchRoadsInRadius = vi.fn();
        globalThis.fetchPOIsInRadius = vi.fn();
        globalThis.buildJunctionLoop = vi.fn();
        globalThis.buildRouteForMode = vi.fn();
        globalThis.OVERLAP_BAD_THRESHOLD = 0.4;
        globalThis.LOOP_GOOD_ENOUGH = 0.4;
        globalThis.POI_TYPES = POI_TYPES;
    });
}

// Usable loop shape — both legs required before ranking.
export function usable(overlap) {
    return { outbound: { coords: ['o'] }, return: { coords: ['r'] }, overlap };
}
export function unusable(overlap = null) {
    return { outbound: null, return: null, overlap };
}
