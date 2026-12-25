// Shared setup for the spread-control.js suites — form, fakes, session fixture.
/**
 * spread-control.js binds the slider listener at load time, so the DOM has to
 * exist before loadScripts. Collaborators other than loading.js / session-state.js
 * / session.js / measured-walk.js are faked on globalThis; withLoading +
 * isBuilding stay real so the retry path is the production mutex, not a stub
 * of it.
 */

import { beforeEach, afterEach, vi } from 'vitest';
import { loadScripts } from './load.js';
import { installRouteOptionsStub } from './route-options-stub.js';
import { installToastStubs } from './toast-stubs.js';

export const OUTBOUND = { coords: [[62.1, 25.7], [62.2, 25.8]], distance: 1200, duration: 700, steps: [] };
export const RETURN = { coords: [[62.2, 25.8], [62.1, 25.7]], distance: 1100, duration: 650, steps: [] };

const FORM_HTML = `
  <input type="range" id="spreadSlider" min="0" max="100" value="50" step="5">
  <input type="checkbox" id="winterMode">
  <input type="checkbox" id="avoidBacktracking">
  <input id="maxDistance" value="5">
  <input id="location" value="">
  <input id="minDistance" value="0">
  <input id="maxMinutes" value="">
  <select id="locationTypeSelect"><option value="any_poi">any POI</option></select>
  <div id="loading"><p>Finding your random destination…</p></div>
  <button id="generateBtn"></button>
`;

export function baseSession(extra = {}) {
    return {
        visitId: 'visit-1',
        startLat: 62.1,
        startLng: 25.7,
        destLat: 62.2,
        destLng: 25.8,
        destName: 'Park',
        tripMode: 'round',
        distance: 2.0,
        ...extra,
    };
}

export let errors;
export let clearRouteLines;
export let buildRouteForMode;
export let renderRouteTail;

/** Call once at a suite's top level. */
export function installSpreadControlSuite() {
    beforeEach(() => {
        document.body.innerHTML = FORM_HTML;

        ({ errors } = installToastStubs());
        globalThis.getRouteColor = () => '#ff0000';
        installRouteOptionsStub();
        clearRouteLines = vi.fn();
        globalThis.clearRouteLines = clearRouteLines;
        renderRouteTail = vi.fn(() => ({ totalWalkKm: 2.4 }));
        globalThis.renderRouteTail = renderRouteTail;
        buildRouteForMode = vi.fn(async () => ({
            outbound: OUTBOUND,
            return: RETURN,
        }));
        globalThis.buildRouteForMode = buildRouteForMode;

        vi.useFakeTimers();
        loadScripts('session-state', 'measured-walk', 'session', 'loading', 'spread-control');
    });

    afterEach(() => {
        vi.useRealTimers();
    });
}
