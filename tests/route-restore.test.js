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

  // The restore half. computeRouteTotals substitutes the crow-flies
  // distance for an absent return leg on a round trip, so re-displaying a stored
  // round trip that has an outbound but no return geometry added a straight line
  // ON TOP of a total that already covered the whole walk — the entry grew every
  // time it was opened. A zero-distance return stub says "measured, contributes
  // nothing" and leaves the stored total alone.
  test('a round-trip entry with no return geometry does not re-add the straight line', () => {
    restoreResult(sampleEntry({
      returnRouteCoords: null,
      returnRouteDistance: undefined,
      returnRouteDuration: undefined,
    }));

    const args = displayRouteCalls[0];
    expect(args.outbound.distance).toBe(3000);
    expect(args.ret).not.toBeNull();
    expect(args.ret.distance).toBe(0);
    expect(args.ret.duration).toBe(0);
    expect(args.ret.coords).toEqual([]);
  });

  test('a one-way entry with no return geometry keeps a null return leg', () => {
    restoreResult(sampleEntry({
      tripMode: 'one-way',
      returnRouteCoords: null,
      returnRouteDistance: undefined,
      returnRouteDuration: undefined,
    }));

    expect(displayRouteCalls[0].ret).toBeNull();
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
