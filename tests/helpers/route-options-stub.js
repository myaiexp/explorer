// Stand-in for route-options.js's readRouteBuildOptions, for suites that fake the form read.
import { vi } from 'vitest';

// computeSpreadParams at the slider's default of 50.
export const SPREAD = { offsetMult: 0.1225, viaTs: [0.25, 0.5, 0.75] };

/**
 * What readRouteBuildOptions returns for a default form, with `over` on top.
 * route-options.test.js compares it with the real function, so an option added
 * or renamed there has to change here too.
 *
 * An override that is not one of the options throws: a renamed option would
 * otherwise leave suites setting a key production no longer reads.
 */
export function routeBuildOptions(tripMode, over = {}) {
    const defaults = {
        tripMode,
        winterMode: false,
        maxKm: 5,
        spread: SPREAD,
        degraded: false,
        avoidBacktracking: false,
    };
    for (const key of Object.keys(over)) {
        if (!Object.hasOwn(defaults, key)) throw new Error(`not a route build option: ${key}`);
    }
    return { ...defaults, ...over };
}

/**
 * Replace the readRouteBuildOptions global with a vi.fn returning those options
 * for whichever trip mode it is called with, and return the mock. A later call,
 * or loading route-options.js, replaces it.
 */
export function installRouteOptionsStub(over = {}) {
    const stub = vi.fn((tripMode) => routeBuildOptions(tripMode, over));
    globalThis.readRouteBuildOptions = stub;
    return stub;
}
