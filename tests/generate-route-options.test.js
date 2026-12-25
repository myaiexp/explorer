/**
 * Tests for the route-options.js ↔ generate.js seam: generate.js over the real
 * readRouteBuildOptions.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';
import { loadScripts } from './helpers/load.js';
import { installGenerateSuite, generate, resolveOpts, buildRouteForDestination } from './helpers/generate-suite.js';

installGenerateSuite();

// The real route-options.js ↔ generate.js seam:
// unlike every other test in this file, these load the REAL readRouteBuildOptions
// (route-options.js) instead of faking it, so a mistake in how route-options.js
// reads tripMode/degraded — or in how generate.js threads them down — shows up
// here even though buildRouteForDestination itself stays faked.
describe('real route-options.js wiring', () => {
  beforeEach(() => {
    globalThis.isSelfHostedDown = vi.fn(() => false);
    // Overwrites the faked readRouteBuildOptions installed by the outer
    // beforeEach with the real one.
    loadScripts('route-options');
  });

  test('a round-trip generate passes tripMode and degraded to buildRouteForDestination', async () => {
    document.getElementById('roundTrip').checked = true;
    document.getElementById('oneWay').checked = false;

    await generate();

    // destination-resolve.js runs findBestLoop unconditionally for any
    // non-degraded round trip — generate.js just needs to get tripMode and
    // degraded down there correctly, which is what this pins.
    expect(buildRouteForDestination).toHaveBeenCalledWith(60, 24, expect.objectContaining({
      tripMode: 'round', degraded: false,
    }));
  });

  // The checkbox end to end: route-options.js reads #avoidBacktracking, and
  // generate.js has to both widen the divisor and forward the flag.
  test('a checked #avoidBacktracking widens the divisor and reaches the route build', async () => {
    document.getElementById('roundTrip').checked = true;
    document.getElementById('oneWay').checked = false;
    document.getElementById('avoidBacktracking').checked = true;

    await generate();

    expect(resolveOpts().straightMax).toBeCloseTo(5.2 / 3.4);
    expect(buildRouteForDestination).toHaveBeenCalledWith(60, 24, expect.objectContaining({
      tripMode: 'round', avoidBacktracking: true,
    }));
  });

  test('an unchecked #avoidBacktracking keeps the 2.6 divisor and forwards false', async () => {
    document.getElementById('roundTrip').checked = true;
    document.getElementById('oneWay').checked = false;
    document.getElementById('avoidBacktracking').checked = false;

    await generate();

    expect(resolveOpts().straightMax).toBeCloseTo(5.2 / 2.6);
    expect(buildRouteForDestination.mock.calls[0][2].avoidBacktracking).toBe(false);
  });

  test('one-way forwards tripMode to the route build', async () => {
    document.getElementById('roundTrip').checked = false;
    document.getElementById('oneWay').checked = true;

    await generate();

    expect(buildRouteForDestination).toHaveBeenCalledWith(60, 24, expect.objectContaining({
      tripMode: 'one-way',
    }));
  });
});
