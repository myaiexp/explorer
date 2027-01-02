// @vitest-environment jsdom
/**
 * Tests for route-restore.js's restoreResult (re-display history/favorite).
 *
 * The contract that must not regress: restoreResult is a pure re-display and
 * must NEVER call saveToHistory. displayRoute used to persist on every list
 * click, duplicating history rows and cloud outbox mutations.
 */

import { describe, test, expect } from 'vitest';
import {
  installRouteRestoreSuite,
  clearMapCalls, displayRouteCalls, saveToHistoryCalls, warnings,
} from './helpers/route-restore-suite.js';

installRouteRestoreSuite();

function sampleEntry(over = {}) {
  return {
    startLat: 62.1,
    startLng: 25.7,
    destLat: 62.2,
    destLng: 25.8,
    startLabel: 'Jyväskylä',
    destName: 'Harju',
    tripMode: 'round',
    distance: 6,
    routeDistance: 3,
    returnRouteDistance: 3,
    routeCoords: [[62.1, 25.7], [62.2, 25.8]],
    returnRouteCoords: [[62.2, 25.8], [62.1, 25.7]],
    routeDuration: 2000,
    returnRouteDuration: 2000,
    ...over,
  };
}

const STRAIGHT_KM = 2.5;

/** The totals the panel would show: the real computeRouteTotals over the legs handed to displayRoute. */
function shownTotals() {
  const { outbound, ret, tripMode } = displayRouteCalls[0];
  return computeRouteTotals(outbound, ret, STRAIGHT_KM, tripMode);
}

describe('restoreResult — re-display must not persist', () => {
  test('calls displayRoute once and never saveToHistory', () => {
    restoreResult(sampleEntry());

    expect(clearMapCalls).toBe(1);
    expect(displayRouteCalls).toHaveLength(1);
    expect(saveToHistoryCalls).toHaveLength(0);
  });

  test('forwards entry fields into displayRoute with km→metres distances', () => {
    restoreResult(sampleEntry());

    const args = displayRouteCalls[0];
    expect(args.startLat).toBe(62.1);
    expect(args.startLng).toBe(25.7);
    expect(args.destLat).toBe(62.2);
    expect(args.destLng).toBe(25.8);
    expect(args.locationInput).toBe('Jyväskylä');
    expect(args.destName).toBe('Harju');
    expect(args.tripMode).toBe('round');
    // Persisted km become OSRM-shaped metres for computeRouteTotals.
    expect(args.outbound.distance).toBe(3000);
    expect(args.ret.distance).toBe(3000);
    expect(args.outbound.coords).toEqual([[62.1, 25.7], [62.2, 25.8]]);
    expect(args.ret.coords).toEqual([[62.2, 25.8], [62.1, 25.7]]);
  });

  test('forwards entry.poiCategory so restore does not inherit the live form', () => {
    restoreResult(sampleEntry({ poiCategory: 'culture' }));
    expect(displayRouteCalls[0].poiCategory).toBe('culture');
  });

  test('passes poiCategory: null when the entry has none (history/favorite)', () => {
    restoreResult(sampleEntry());
    expect(displayRouteCalls[0].poiCategory).toBeNull();
  });

  test('legacy entries without per-leg distances assign the total to outbound', () => {
    restoreResult(sampleEntry({
      routeDistance: undefined,
      returnRouteDistance: undefined,
      distance: 5.5,
    }));

    const args = displayRouteCalls[0];
    expect(args.outbound.distance).toBe(5500);
    // No per-leg data → return leg distance falls back to 0.
    expect(args.ret.distance).toBe(0);
    expect(saveToHistoryCalls).toHaveLength(0);
  });

  // Without per-leg distances the outbound carries the whole stored total, so a
  // null return leg would make computeRouteTotals add a straight line on top and
  // the entry would grow every time it was opened.
  test('a legacy round trip with no return geometry does not re-add the straight line', () => {
    restoreResult(sampleEntry({
      distance: 6,
      routeDistance: undefined,
      returnRouteCoords: null,
      returnRouteDistance: undefined,
      returnRouteDuration: undefined,
    }));

    expect(displayRouteCalls[0].ret).toEqual({ coords: [], distance: 0, duration: 0 });
    expect(shownTotals()).toMatchObject({ totalWalkKm: 6, estimated: false });
  });

  test.each([
    ['saved on this device', { routeDistance: 6 }],
    ['from the cloud, which stores only the total', { routeDistance: undefined }],
  ])('a one-way entry %s keeps a null return leg', (_source, stored) => {
    restoreResult(sampleEntry({
      tripMode: 'one-way',
      returnRouteCoords: null,
      returnRouteDistance: undefined,
      returnRouteDuration: undefined,
      ...stored,
    }));

    expect(displayRouteCalls[0].ret).toBeNull();
    expect(shownTotals()).toMatchObject({ totalWalkKm: 6, estimated: false });
  });

  test('entries with no stored coords still re-display without persisting', () => {
    restoreResult(sampleEntry({
      routeCoords: null,
      returnRouteCoords: null,
      routeDistance: undefined,
      returnRouteDistance: undefined,
    }));

    expect(displayRouteCalls[0].outbound).toBeNull();
    expect(displayRouteCalls[0].ret).toBeNull();
    expect(saveToHistoryCalls).toHaveLength(0);
  });
});

// A round trip with a leg that failed to route can still be starred. Its stored
// distance is the routed leg plus the crow-flies stand-in, shown as an estimate,
// and reopening the favorite has to show that same estimate.
describe('restoreResult — a favorite with a leg missing', () => {
  test('a failed return leg is estimated again, not counted as zero', () => {
    restoreResult(sampleEntry({
      distance: 3 + STRAIGHT_KM,
      returnRouteCoords: null,
      returnRouteDistance: null,
      returnRouteDuration: null,
    }));

    expect(shownTotals()).toMatchObject({
      outKm: 3, retKm: STRAIGHT_KM, totalWalkKm: 3 + STRAIGHT_KM, estimated: true,
    });
  });

  test('a failed outbound leg keeps the measured return', () => {
    restoreResult(sampleEntry({
      distance: STRAIGHT_KM + 3,
      routeCoords: null,
      routeDistance: null,
      routeDuration: null,
    }));

    expect(shownTotals()).toMatchObject({
      outKm: STRAIGHT_KM, retKm: 3, totalWalkKm: STRAIGHT_KM + 3, estimated: true,
    });
  });

  test('a return leg measured but stored without geometry still counts its distance', () => {
    restoreResult(sampleEntry({ distance: 7, returnRouteDistance: 4, returnRouteCoords: null }));

    expect(displayRouteCalls[0].ret.coords).toEqual([]);
    expect(shownTotals()).toMatchObject({
      totalWalkKm: 7, totalDuration: 4000, estimated: false,
    });
  });

  // The outbound already carries the whole total here, so adding the return's own
  // distance would count that leg twice.
  test('an entry with only the return distance stored does not count it twice', () => {
    restoreResult(sampleEntry({ distance: 6, routeDistance: null, returnRouteDistance: 3 }));

    expect(shownTotals()).toMatchObject({ totalWalkKm: 6, estimated: false });
  });

  // Both polylines can be trimmed to free storage. Nothing is drawn but the dashed
  // line, and the badge calls the total a straight line, so it has to be one.
  test('an entry with neither geometry stays a straight-line double', () => {
    restoreResult(sampleEntry({ routeCoords: null, returnRouteCoords: null }));

    expect(shownTotals()).toMatchObject({ totalWalkKm: 2 * STRAIGHT_KM, estimated: true });
  });
});

// The history and favorites rows stay clickable during a build. A build draws
// its result over whatever is on screen, so a restore in between would leave the
// panel naming one route while the lines and the session belong to another.
describe('restoreResult — while a build is running', () => {
  test('warns and leaves the map and panel alone, then works once the build ends', async () => {
    const held = Promise.withResolvers();
    const build = withLoading(() => held.promise);

    restoreResult(sampleEntry());

    expect(warnings).toEqual(['Still building your route — hang tight.']);
    expect(clearMapCalls).toBe(0);
    expect(displayRouteCalls).toHaveLength(0);

    held.resolve();
    await build;
    restoreResult(sampleEntry());

    expect(warnings).toHaveLength(1);
    expect(clearMapCalls).toBe(1);
    expect(displayRouteCalls).toHaveLength(1);
  });
});
