/**
 * Tests for what generate.js persists when a leg could not be built: the route
 * is still displayed, but only a measured walk reaches history.
 */

import { describe, test, expect, beforeEach } from 'vitest';
import { 
  installGenerateSuite, generate, DEST, OUTBOUND,
  displayRouteCalls, saveToHistoryCalls, buildRouteForDestination,
 } from './helpers/generate-suite.js';

installGenerateSuite();

describe('undefined-legs path (no candidate loop could be built)', () => {
  beforeEach(() => {
    buildRouteForDestination.mockResolvedValue({
      dest: DEST, destName: 'Park',
      outbound: undefined, return: undefined,
      overlap: null,
    });
  });

  test('displays the dest without legs (dashed straight-line fallback is first-render UX)', async () => {
    await generate();

    expect(displayRouteCalls).toHaveLength(1);
    expect(displayRouteCalls[0].outbound).toBeUndefined();
    expect(displayRouteCalls[0].ret).toBeUndefined();
    expect(displayRouteCalls[0].destLat).toBe(61);
    expect(displayRouteCalls[0].destLng).toBe(25);
  });

  test('does not persist a fake walk to history / cloud', async () => {
    await generate();

    expect(saveToHistoryCalls).toHaveLength(0);
  });

  test('does not persist a truthy outbound with empty coords', async () => {
    buildRouteForDestination.mockResolvedValue({
      dest: DEST, destName: 'Park',
      outbound: { coords: [], duration: 1, distance: 1 }, return: null,
      overlap: null,
    });

    await generate();

    expect(displayRouteCalls).toHaveLength(1);
    expect(saveToHistoryCalls).toHaveLength(0);
  });

  // computeRouteTotals substitutes the crow-flies distance for a
  // missing return leg, so a round trip that only routed outbound was stored in
  // history and the cloud backup with half its distance fabricated — presented
  // as measured km, and with the missing leg's time dropped from the duration.
  test('does not persist a round trip whose return leg failed', async () => {
    buildRouteForDestination.mockResolvedValue({
      dest: DEST, destName: 'Park',
      outbound: OUTBOUND, return: null,
      overlap: null,
    });

    await generate();

    expect(displayRouteCalls).toHaveLength(1);
    expect(saveToHistoryCalls).toHaveLength(0);
  });

  test('does not persist a round trip whose return leg has empty coords', async () => {
    buildRouteForDestination.mockResolvedValue({
      dest: DEST, destName: 'Park',
      outbound: OUTBOUND, return: { coords: [], distance: 1, duration: 1 },
      overlap: null,
    });

    await generate();

    expect(saveToHistoryCalls).toHaveLength(0);
  });

  test('one-way persists with only an outbound leg (return is always absent)', async () => {
    buildRouteForDestination.mockResolvedValue({
      dest: DEST, destName: 'Park',
      outbound: OUTBOUND, return: null,
      overlap: null,
    });
    document.getElementById('oneWay').checked = true;
    document.getElementById('roundTrip').checked = false;

    await generate();

    expect(saveToHistoryCalls).toHaveLength(1);
  });
});
