// Shared setup for the generate.js suites — form, collaborator fakes, fixtures.
/**
 * generate.js is a non-module script. Collaborators (resolveStart,
 * resolveCandidatePool, screenCandidatePool, buildRouteForDestination,
 * displayRoute, saveToHistory, withLoading, rejectIfBuilding, …) are
 * resolved as globals at call time, so the suites stub them — generate has no
 * SCRIPT_DEPS entry. The trip-mode read (route-options.js) and the stored-row
 * coords check (visit-shape.js) are real.
 */

import { beforeEach, vi } from 'vitest';
import { loadScripts } from './load.js';
import { installRouteOptionsStub } from './route-options-stub.js';
import { installToastStubs } from './toast-stubs.js';

export const DEST = { lat: 61, lng: 25, name: 'Park' };

const FORM_HTML = `
  <input id="minDistance" value="1">
  <input id="maxDistance" value="5.2">
  <input type="radio" name="tripMode" id="roundTrip" value="round" checked>
  <input type="radio" name="tripMode" id="oneWay" value="one-way">
  <select id="locationTypeSelect">
    <option value="any">any</option>
    <option value="roads">roads</option>
    <option value="any_poi">any_poi</option>
    <option value="park" selected>park</option>
  </select>
  <input type="checkbox" id="winterMode">
  <input type="checkbox" id="avoidBacktracking">
  <input type="range" id="spreadSlider" min="0" max="100" value="50">
  <div id="notification" class="active"></div>
  <button id="generateBtn"></button>
  <div id="loading"><p></p></div>
`;

export const OUTBOUND = { coords: [[60, 24], [61, 25]], distance: 3000, duration: 2000 };
export const RETURN = { coords: [[61, 25], [60, 24]], distance: 3000, duration: 2000 };

export let errors;
export let warnings;
export let sessionClears;
export let clearMapCalls;
export let saveSettingsCalls;
export let displayRouteCalls;
export let saveToHistoryCalls;
export let inflight;
export let resolveStart;
export let resolveCandidatePool;
export let screenCandidatePool;
export let buildRouteForDestination;

/** Call once at a suite's top level. */
export function installGenerateSuite() {
  beforeEach(() => {
    document.body.innerHTML = FORM_HTML;
    sessionClears = 0;
    clearMapCalls = 0;
    saveSettingsCalls = 0;
    displayRouteCalls = [];
    saveToHistoryCalls = [];
    inflight = undefined;

    // readTripMode for real; readRouteBuildOptions is faked over it below.
    loadScripts('route-options');
    ({ errors, warnings } = installToastStubs());
    globalThis.setCurrentSession = (v) => { if (v === null) sessionClears++; };
    globalThis.clearMap = () => { clearMapCalls++; };
    globalThis.saveSettings = () => { saveSettingsCalls++; };
    globalThis.getVisits = () => [{ destLat: 62, destLng: 26 }];
    installRouteOptionsStub({ maxKm: 5.2 });
    globalThis.OVERLAP_BAD_THRESHOLD = 0.4;
    globalThis.POI_TYPES = [{ key: 'park' }, { key: 'cafe' }];

    globalThis.rejectIfBuilding = () => false;
    globalThis.withLoading = (fn) => {
      inflight = (async () => { await fn(() => {}); return true; })();
      return inflight;
    };

    resolveStart = vi.fn(async () => ({ startLat: 60, startLng: 24, locationInput: 'Home' }));
    resolveCandidatePool = vi.fn(async () => ({
      candidatePool: [DEST], dest: DEST, destName: 'Park',
    }));
    screenCandidatePool = vi.fn(async (_lat, _lng, { candidatePool, dest, destName }) => ({
      candidatePool, dest, destName, waterLocked: false,
    }));
    buildRouteForDestination = vi.fn(async () => ({
      dest: DEST, destName: 'Park',
      outbound: OUTBOUND, return: RETURN,
      overlap: 0.1,
    }));
    globalThis.resolveStart = resolveStart;
    globalThis.resolveCandidatePool = resolveCandidatePool;
    globalThis.screenCandidatePool = screenCandidatePool;
    globalThis.buildRouteForDestination = buildRouteForDestination;

    globalThis.displayRoute = (args) => {
      displayRouteCalls.push(args);
      return { id: 'sess-1', ...args };
    };
    globalThis.saveToHistory = (session) => { saveToHistoryCalls.push(session); };

    // measured-walk.js for real: the history gate is its isMeasuredWalk, a pure
    // predicate with no collaborators of its own to clobber.
    loadScripts('visit-shape', 'measured-walk', 'session', 'generate');
  });
}

export async function generate() {
  await globalThis.generateDestination();
}

export function resolveOpts() {
  return resolveCandidatePool.mock.calls.at(-1)[2];
}
