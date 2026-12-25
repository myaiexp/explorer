/**
 * Shared setup for the visited.js suites (visited-sync.test.js and
 * visited-display.test.js). visited.js is a non-module script that assigns
 * globalThis.toggleVisited/toggleVisitedLayer/updateVisitedCounter; its free
 * identifiers (syncedPut, syncedDelete, getCurrentSession, syncMarkVisitedBtn,
 * renderVisitedLayer, maybeRequestConsent, …) resolve to the stubs installed on
 * globalThis below — the same collaborators index.html wires up at runtime —
 * once helpers/load.js has evaluated it. getVisits and VISITS_KEY come from the
 * real storage.js, and snapshotSession from the real session.js. The call logs and counts are live bindings, reset
 * before each test.
 */

import { beforeEach, vi } from 'vitest';
import { loadScripts } from './load.js';
import { installSyncedMirrorStubs } from './synced-mirror.js';

export let putCalls;
export let deleteCalls;
export let setWriteOk;
export let syncBtnCalls;
export let renderLayerCalls;
export let consentCalls;

/** Seed the DOM and collaborators per test, then load the real scripts. */
export function installVisitedSuite() {
  beforeEach(() => {
    localStorage.clear();
    syncBtnCalls = 0;
    renderLayerCalls = 0;
    consentCalls = 0;

    document.body.innerHTML =
      '<span id="visitedCount"></span><span id="exploredCount"></span><button id="toggleVisitedLayerBtn"></button>';

    let currentSession = null;
    globalThis.getCurrentSession = () => currentSession;
    globalThis.setCurrentSession = (s) => {
      currentSession = s;
      return currentSession;
    };

    ({ putCalls, deleteCalls, setWriteOk } = installSyncedMirrorStubs({ recordPutData: true }));

    globalThis.maybeRequestConsent = () => { consentCalls++; };
    globalThis.syncMarkVisitedBtn = () => { syncBtnCalls++; };
    globalThis.renderVisitedLayer = () => { renderLayerCalls++; };
    globalThis.map = { removeLayer: vi.fn(), addLayer: vi.fn() };
    globalThis.visitedLayerGroup = { addTo: vi.fn() };

    // Real snapshotSession (session.js) — visited needs minting, not a shallow
    // fixture copy. Other collaborators stay faked above.
    loadScripts('storage', 'session', 'visited');
  });
}
