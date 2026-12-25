// Shared setup for the OSRM public-fallback suites — load, latch reset, fixture points.
/**
 * load.js's SCRIPT_DEPS already lists osrm's real edges (net, geo-utils), so
 * loadScripts('osrm') evaluates the production module in this realm, same as
 * osrm.test.js.
 */

import { beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { loadScripts } from './load.js';

/** Call once at a suite's top level. */
export function installOsrmFallbackSuite() {
    beforeAll(() => {
        loadScripts('osrm');
    });

    beforeEach(() => {
        globalThis.resetOsrmFallbackState();
    });

    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
        vi.useRealTimers();
    });
}

export const START = { lat: 60, lng: 24 };
export const C0 = { lat: 60.05, lng: 24.05 };
export const ROUTE_SUFFIX = '24,60;24.1,60.1?overview=full&geometries=geojson&steps=true&continue_straight=true';
export const VIA = { lat: 60, lng: 24 };
export const NEAREST_SUFFIX = `${VIA.lng},${VIA.lat}?number=1`;
