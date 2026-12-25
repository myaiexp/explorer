// @vitest-environment jsdom
/**
 * Tests for route-restore.js's buildAndDisplay (pick-on-map / share-link build
 * path): unlike restoreResult, a successful build does persist.
 */

import { describe, test, expect, vi } from 'vitest';
import { SPREAD, installRouteOptionsStub } from './helpers/route-options-stub.js';
import {
  installRouteRestoreSuite,
  clearMapCalls, displayRouteCalls, saveToHistoryCalls, buildRouteCalls,
} from './helpers/route-restore-suite.js';

installRouteRestoreSuite();

describe('buildAndDisplay — successful build persists', () => {
  test('clears, builds, displays, and saveToHistory after a successful build', async () => {
    const onProgress = vi.fn();
    await buildAndDisplay(62.1, 25.7, 62.2, 25.8, {
      tripMode: 'round',
      locationInput: 'Jyväskylä',
      destName: 'Harju',
      onProgress,
      loadingMessage: 'Building…',
      buildingMessage: 'Routing…',
    });

    expect(clearMapCalls).toBe(1);
    expect(onProgress).toHaveBeenCalledWith('Building…');
    expect(buildRouteCalls).toHaveLength(1);
    expect(displayRouteCalls).toHaveLength(1);
    expect(saveToHistoryCalls).toHaveLength(1);
    // Pick-on-map / share-link have no category of their own; passing null
    // (not omitting the field) is what stops displayRoute inheriting the form.
    expect(displayRouteCalls[0].poiCategory).toBeNull();
  });

  // Same rule as generate.js's gate: a round trip missing its
  // return leg is a part-fabricated total, so pick-on-map and shared-link
  // restores must not persist it either.
  test('does not persist a round trip whose return leg failed', async () => {
    globalThis.buildRouteForMode = async (...args) => {
      buildRouteCalls.push(args);
      return {
        outbound: { coords: [[62.1, 25.7], [62.2, 25.8]], distance: 3000, duration: 2000 },
        return: null,
      };
    };

    await buildAndDisplay(62.1, 25.7, 62.2, 25.8, {
      tripMode: 'round', locationInput: 'x', destName: 'y', onProgress: () => {},
    });

    expect(displayRouteCalls).toHaveLength(1);
    expect(saveToHistoryCalls).toHaveLength(0);
  });

  test('forwards an explicit poiCategory option through to displayRoute', async () => {
    await buildAndDisplay(62.1, 25.7, 62.2, 25.8, {
      tripMode: 'round',
      locationInput: 'x',
      destName: 'y',
      poiCategory: 'activity',
      onProgress: () => {},
    });
    expect(displayRouteCalls[0].poiCategory).toBe('activity');
  });

  // buildAndDisplay used to clearMap() before an awaited build. When
  // that build threw (OSRM down, a junction fetch failing), displayRoute was
  // never reached, so the dashed straight-line fallback never ran either: the
  // user was left with a blank map while the result panel and the session still
  // described the route that had just been wiped off it. Nothing is destroyed
  // until the replacement exists — the same rule as
  // the spread reroute, applied to the two "we know where we're going" flows.
  test('a throwing build leaves the previous map view intact', async () => {
    globalThis.buildRouteForMode = async () => { throw new Error('OSRM down'); };

    await expect(buildAndDisplay(62.1, 25.7, 62.2, 25.8, {
      tripMode: 'round',
      locationInput: 'x',
      destName: 'y',
      onProgress: () => {},
    })).rejects.toThrow('OSRM down');

    expect(clearMapCalls).toBe(0);
    expect(displayRouteCalls).toHaveLength(0);
    expect(saveToHistoryCalls).toHaveLength(0);
  });

  test('clearMap runs before displayRoute, so the old view is replaced not stacked', async () => {
    // displayRoute adds markers/circles/polylines on top rather than replacing
    // them, so deferring the clear must not defer it past the draw.
    const order = [];
    const fakeClear = globalThis.clearMap;
    globalThis.clearMap = () => { fakeClear(); order.push('clear'); };
    const realDisplay = globalThis.displayRoute;
    globalThis.displayRoute = (args) => { order.push('display'); return realDisplay(args); };

    await buildAndDisplay(62.1, 25.7, 62.2, 25.8, {
      tripMode: 'round',
      locationInput: 'x',
      destName: 'y',
      onProgress: () => {},
    });

    expect(order).toEqual(['clear', 'display']);
  });

  test('spreads readRouteBuildOptions into buildRouteForMode', async () => {
    // Every option differs from the stub's default, so a dropped one shows.
    const options = {
      winterMode: true, maxKm: 9, spread: { ...SPREAD, offsetMult: 0.4 },
      degraded: true, avoidBacktracking: true,
    };
    installRouteOptionsStub(options);

    await buildAndDisplay(62.1, 25.7, 62.2, 25.8, {
      tripMode: 'round',
      locationInput: 'x',
      destName: 'y',
      onProgress: () => {},
    });

    expect(readRouteBuildOptions).toHaveBeenCalledWith('round');
    expect(buildRouteCalls[0][4]).toEqual(expect.objectContaining({ tripMode: 'round', ...options }));
  });

  test('one-way helper result is forwarded into buildRouteForMode', async () => {
    await buildAndDisplay(62.1, 25.7, 62.2, 25.8, {
      tripMode: 'one-way',
      locationInput: 'x',
      destName: 'y',
      onProgress: () => {},
    });

    expect(readRouteBuildOptions).toHaveBeenCalledWith('one-way');
    const opts = buildRouteCalls[0][4];
    expect(opts.tripMode).toBe('one-way');
    expect(opts.winterMode).toBe(false);
    expect(opts.spread).toBe(SPREAD);
    expect(saveToHistoryCalls).toHaveLength(1);
  });

  test('does not call saveToHistory when the build throws', async () => {
    globalThis.buildRouteForMode = async () => {
      throw new Error('OSRM down');
    };

    await expect(buildAndDisplay(62.1, 25.7, 62.2, 25.8, {
      tripMode: 'round',
      locationInput: 'x',
      destName: 'y',
      onProgress: () => {},
    })).rejects.toThrow('OSRM down');

    expect(displayRouteCalls).toHaveLength(0);
    expect(saveToHistoryCalls).toHaveLength(0);
  });

  test('does not persist a fake walk when the build returns no outbound leg', async () => {
    globalThis.buildRouteForMode = async () => ({
      outbound: undefined, return: undefined,
    });

    await buildAndDisplay(62.1, 25.7, 62.2, 25.8, {
      tripMode: 'round',
      locationInput: 'x',
      destName: 'y',
      onProgress: () => {},
    });

    expect(displayRouteCalls).toHaveLength(1);
    expect(saveToHistoryCalls).toHaveLength(0);
  });

  test('does not persist a truthy outbound with empty coords', async () => {
    globalThis.buildRouteForMode = async () => ({
      outbound: { coords: [], duration: 1, distance: 1 }, return: null,
    });

    await buildAndDisplay(62.1, 25.7, 62.2, 25.8, {
      tripMode: 'round',
      locationInput: 'x',
      destName: 'y',
      onProgress: () => {},
    });

    expect(displayRouteCalls).toHaveLength(1);
    expect(saveToHistoryCalls).toHaveLength(0);
  });
});
