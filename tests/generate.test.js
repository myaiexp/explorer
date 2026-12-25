/**
 * Tests for generate.js — the only entry that picks a *new* destination. pick-mode / share-link route to a dest the user
 * already chose; this file is the form → resolve → screen → build → display
 * → persist pipeline: the guards, the form reads and the collaborator wiring.
 */

import { describe, test, expect } from 'vitest';
import { SPREAD, installRouteOptionsStub } from './helpers/route-options-stub.js';
import { 
  installGenerateSuite, generate, resolveOpts, DEST, OUTBOUND, RETURN,
  errors, warnings, sessionClears, clearMapCalls, displayRouteCalls, saveToHistoryCalls, inflight,
  resolveStart, resolveCandidatePool, screenCandidatePool, buildRouteForDestination,
 } from './helpers/generate-suite.js';

installGenerateSuite();

describe('rejectIfBuilding runs before any mutation', () => {
  test('bails without clearing the session or starting the pipeline', async () => {
    globalThis.rejectIfBuilding = () => true;
    await generate();

    expect(sessionClears).toBe(0);
    expect(errors).toHaveLength(0);
    expect(resolveStart).not.toHaveBeenCalled();
    expect(inflight).toBeUndefined();
  });
});

describe('min/max distance guards', () => {
  test.each([
    ['0', '0', 'Please enter a valid maximum distance greater than 0.'],
    ['0', '-1', 'Please enter a valid maximum distance greater than 0.'],
    ['1', '', 'Please enter a valid maximum distance greater than 0.'],
    ['1', 'abc', 'Please enter a valid maximum distance greater than 0.'],
    ['-1', '5', 'Minimum distance cannot be negative.'],
    ['5', '5', 'Minimum distance must be less than maximum distance.'],
    ['6', '5', 'Minimum distance must be less than maximum distance.'],
  ])('min=%s max=%s → %s', async (min, max, message) => {
    document.getElementById('minDistance').value = min;
    document.getElementById('maxDistance').value = max;

    await generate();

    expect(errors).toEqual([message]);
    expect(sessionClears).toBe(0);
    expect(resolveStart).not.toHaveBeenCalled();
    expect(displayRouteCalls).toHaveLength(0);
    expect(saveToHistoryCalls).toHaveLength(0);
  });

  // Empty / non-numeric min is "no floor" — parseFloat → NaN → 0. Invalid max
  // still errors above; a missing budget cannot start a search.
  test.each([
    ['', '5'],
    ['abc', '5'],
  ])('min=%s max=%s coerces minKm to 0 and starts the pipeline', async (min, max) => {
    document.getElementById('minDistance').value = min;
    document.getElementById('maxDistance').value = max;

    await generate();

    expect(errors).toHaveLength(0);
    expect(resolveStart).toHaveBeenCalledOnce();
    expect(resolveOpts().straightMin).toBe(0);
    expect(resolveOpts().straightMax).toBeCloseTo(Number(max) / 2.6);
  });
});

describe('routingStrategy mapping', () => {
  test.each([
    ['park', 'poi'],
    ['unknown_thing', 'poi'],
    ['any', 'any'],
    ['roads', 'roads'],
    ['any_poi', 'any_poi'],
  ])('select value %s → routingStrategy %s (raw kept)', async (raw, strategy) => {
    const sel = document.getElementById('locationTypeSelect');
    if (![...sel.options].some((o) => o.value === raw)) {
      sel.add(new Option(raw, raw));
    }
    sel.value = raw;

    await generate();

    const opts = resolveOpts();
    expect(opts.routingStrategy).toBe(strategy);
    expect(opts.rawLocationType).toBe(raw);
  });
});

describe('straight-line scale', () => {
  test('round-trip divides the budget by 2.6', async () => {
    document.getElementById('roundTrip').checked = true;
    document.getElementById('oneWay').checked = false;

    await generate();

    const opts = resolveOpts();
    expect(opts.straightMin).toBeCloseTo(1 / 2.6);
    expect(opts.straightMax).toBeCloseTo(5.2 / 2.6);
  });

  test('one-way divides the budget by 1.3', async () => {
    document.getElementById('roundTrip').checked = false;
    document.getElementById('oneWay').checked = true;

    await generate();

    const opts = resolveOpts();
    expect(opts.straightMin).toBeCloseTo(1 / 1.3);
    expect(opts.straightMax).toBeCloseTo(5.2 / 1.3);
    expect(readRouteBuildOptions).toHaveBeenCalledWith('one-way');
  });

  // The wider envelope adds length for the same destination distance, so the
  // destination has to be picked closer or the loop runs past the budget. The
  // toggle owns both halves; splitting them would ship the length without the
  // allowance for it.
  test('avoid-backtracking round-trips divide by the wider 3.4 instead', async () => {
    document.getElementById('roundTrip').checked = true;
    document.getElementById('oneWay').checked = false;
    installRouteOptionsStub({ maxKm: 5.2, avoidBacktracking: true });

    await generate();

    const opts = resolveOpts();
    expect(opts.straightMin).toBeCloseTo(1 / 3.4);
    expect(opts.straightMax).toBeCloseTo(5.2 / 3.4);
  });

  test('one-way ignores it — there is no envelope to widen', async () => {
    document.getElementById('roundTrip').checked = false;
    document.getElementById('oneWay').checked = true;
    installRouteOptionsStub({ maxKm: 5.2, avoidBacktracking: true });

    await generate();

    const opts = resolveOpts();
    expect(opts.straightMax).toBeCloseTo(5.2 / 1.3);
  });
});

describe('pipeline wiring', () => {
  test('happy path displays, persists, and forwards dests / modes / spread', async () => {
    installRouteOptionsStub({ maxKm: 5.2, winterMode: true });

    await generate();

    expect(resolveStart).toHaveBeenCalledOnce();
    expect(clearMapCalls).toBe(1);
    expect(readRouteBuildOptions).toHaveBeenCalledWith('round');
    expect(resolveCandidatePool).toHaveBeenCalledWith(60, 24, expect.objectContaining({
      existingDests: [[62, 26]],
      winterMode: true,
    }));
    expect(screenCandidatePool).toHaveBeenCalledWith(60, 24, expect.objectContaining({
      dest: DEST, destName: 'Park', existingDests: [[62, 26]],
    }));
    expect(buildRouteForDestination).toHaveBeenCalledWith(60, 24, expect.objectContaining({
      dest: DEST, destName: 'Park', maxKm: 5.2, tripMode: 'round',
      spread: SPREAD, winterMode: true,
      existingDests: [[62, 26]],
    }));

    expect(displayRouteCalls).toHaveLength(1);
    expect(displayRouteCalls[0]).toEqual(expect.objectContaining({
      startLat: 60, startLng: 24, destLat: 61, destLng: 25,
      outbound: OUTBOUND, ret: RETURN,
      locationInput: 'Home', destName: 'Park', tripMode: 'round',
      poiCategory: 'park',
    }));
    expect(saveToHistoryCalls).toHaveLength(1);
    expect(errors).toHaveLength(0);
    expect(warnings).toHaveLength(0);
    expect(document.getElementById('notification').classList.contains('active')).toBe(false);
  });

  // The form stays editable while geocoding is pending. The build has to use the
  // budget that passed validation, not whatever the field holds afterwards.
  test('a distance edited during geocoding does not change the budget being built', async () => {
    installRouteOptionsStub({ maxKm: 99 });
    resolveStart.mockImplementation(async () => {
      document.getElementById('minDistance').value = '50';
      document.getElementById('maxDistance').value = '99';
      return { startLat: 60, startLng: 24, locationInput: 'Home' };
    });

    await generate();

    expect(resolveOpts().straightMin).toBeCloseTo(1 / 2.6);
    expect(resolveOpts().straightMax).toBeCloseTo(5.2 / 2.6);
    expect(buildRouteForDestination).toHaveBeenCalledWith(60, 24, expect.objectContaining({
      maxKm: 5.2,
    }));
  });

  test('clearMap runs before displayRoute, so the new route is not wiped', async () => {
    const order = [];
    const { clearMap: fakeClear, displayRoute: fakeDisplay } = globalThis;
    globalThis.clearMap = () => { order.push('clear'); fakeClear(); };
    globalThis.displayRoute = (args) => { order.push('display'); return fakeDisplay(args); };

    await generate();

    expect(order).toEqual(['clear', 'display']);
  });

  test('winterMode from the helper reaches dest-pool and buildRouteForDestination', async () => {
    installRouteOptionsStub({ maxKm: 5.2, winterMode: true });

    await generate();

    expect(resolveCandidatePool).toHaveBeenCalledWith(60, 24, expect.objectContaining({
      winterMode: true,
    }));
    expect(buildRouteForDestination).toHaveBeenCalledWith(60, 24, expect.objectContaining({
      winterMode: true,
    }));
  });

  // The toggle's other half: the 3.4 divisor only picks a closer destination.
  // The wider envelope is built downstream, so the flag has to reach
  // buildRouteForDestination too — dropping it would shrink the walk while the
  // loop kept the legacy geometry.
  test('avoidBacktracking from the helper reaches buildRouteForDestination', async () => {
    installRouteOptionsStub({ maxKm: 5.2, avoidBacktracking: true });

    await generate();

    expect(buildRouteForDestination).toHaveBeenCalledWith(60, 24, expect.objectContaining({
      avoidBacktracking: true,
    }));
  });

  test('getAllExistingDestinations maps visits to [lat, lng] pairs', () => {
    expect(globalThis.getAllExistingDestinations()).toEqual([[62, 26]]);
  });

  test('a stored visit without a usable destination does not stop the build', async () => {
    globalThis.getVisits = () => [null, { id: 'x' }, { destLat: 62, destLng: 26 }];

    await generate();

    expect(errors).toHaveLength(0);
    expect(resolveOpts().existingDests).toEqual([[62, 26]]);
    expect(displayRouteCalls).toHaveLength(1);
  });

  test('resolveStart throw surfaces via showError and does not persist', async () => {
    resolveStart.mockRejectedValue(new Error('geocode failed'));

    await generate();

    expect(errors).toEqual(['geocode failed']);
    expect(displayRouteCalls).toHaveLength(0);
    expect(saveToHistoryCalls).toHaveLength(0);
    // The previous route stays. Clearing before resolveStart left a null
    // session under whatever was still on the map.
    expect(sessionClears).toBe(0);
    expect(clearMapCalls).toBe(0);
  });

  test('a throw during the build leaves the previous session and map in place', async () => {
    buildRouteForDestination.mockRejectedValue(new Error('osrm down'));

    await generate();

    expect(errors).toEqual(['osrm down']);
    expect(displayRouteCalls).toHaveLength(0);
    expect(saveToHistoryCalls).toHaveLength(0);
    expect(clearMapCalls).toBe(0);
    expect(sessionClears).toBe(0);
  });
});
