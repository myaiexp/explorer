// Shared setup for the route-restore.js suites — form and collaborator fakes.
/**
 * route-restore.js resolves clearMap / buildRouteForMode / displayRoute /
 * readRouteBuildOptions / saveToHistory as free globals at call time; the suites
 * stub them. loading.js is real, so restoreResult meets the production mutex.
 */

import { beforeEach } from 'vitest';
import { loadScripts } from './load.js';
import { installRouteOptionsStub } from './route-options-stub.js';
import { installToastStubs } from './toast-stubs.js';

const FORM_HTML = `
  <input type="checkbox" id="winterMode">
  <input id="maxDistance" value="5">
  <div id="loading"><p></p></div>
  <button id="generateBtn"></button>`;

export let clearMapCalls;
export let displayRouteCalls;
export let saveToHistoryCalls;
export let buildRouteCalls;
export let warnings;

/** Call once at a suite's top level. */
export function installRouteRestoreSuite() {
  beforeEach(() => {
    document.body.innerHTML = FORM_HTML;
    clearMapCalls = 0;
    displayRouteCalls = [];
    saveToHistoryCalls = [];
    buildRouteCalls = [];

    ({ warnings } = installToastStubs());
    globalThis.clearMap = () => { clearMapCalls++; };
    globalThis.displayRoute = (args) => {
      displayRouteCalls.push(args);
      return { ...args };
    };
    globalThis.saveToHistory = (session) => { saveToHistoryCalls.push(session); };
    installRouteOptionsStub();
    globalThis.buildRouteForMode = async (...args) => {
      buildRouteCalls.push(args);
      return {
        outbound: { coords: [[62.1, 25.7], [62.2, 25.8]], distance: 3000, duration: 2000 },
        return: { coords: [[62.2, 25.8], [62.1, 25.7]], distance: 3000, duration: 2000 },
      };
    };

    // measured-walk.js for real: buildAndDisplay's persist gate is its isMeasuredWalk,
    // a pure predicate with no collaborators of its own to clobber.
    loadScripts('measured-walk', 'session', 'loading', 'route-restore');
  });
}
