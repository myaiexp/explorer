/**
 * Shared setup for the visited.js suites (visited-sync.test.js and
 * visited-display.test.js). visited.js is a non-module script that assigns
 * globalThis.toggleVisited/toggleVisitedLayer/updateVisitedCounter; its free
 * identifiers (getVisits, syncedPut, syncedDelete, getCurrentSession,
 * syncMarkVisitedBtn, renderVisitedLayer, maybeRequestConsent, …) resolve to
 * the stubs installed on globalThis below — the same collaborators index.html
 * wires up at runtime — once helpers/load.js has evaluated it. snapshotSession
 * is the real pure helper from session.js (loaded with visited), not a
 * hand-copied field list. The call logs and counts are live bindings, reset
 * before each test.
 */

import { beforeEach, vi } from 'vitest';
import { loadScripts } from './load.js';
import { installSyncedMirrorStubs } from './synced-mirror.js';

export const VISITS_KEY = 'walk_visits';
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

    globalThis.VISITS_KEY = VISITS_KEY;
    globalThis.getVisits = () => JSON.parse(localStorage.getItem(VISITS_KEY) || '[]');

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
    loadScripts('session', 'visited');
  });
}
