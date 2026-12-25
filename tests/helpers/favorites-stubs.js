/**
 * Global stubs, DOM fixture and storage reader for loading favorites.js.
 *
 * favorites.js resolves its collaborators (getFavorites, syncedPut/syncedDelete,
 * snapshotSession, getCurrentSession, buildListItem, restoreResult,
 * maybeRequestConsent) as globals at call time, so they are installed on
 * globalThis before loading it via load.js.
 */
import { loadScripts } from './load.js';
import { installSyncedMirrorStubs } from './synced-mirror.js';

export const FAVORITES_KEY = 'walk_favorites';

export function storedFavs() {
  return JSON.parse(localStorage.getItem(FAVORITES_KEY) || '[]');
}

/** Call from beforeEach. `restored` collects what restoreResult was handed. */
export function installFavoritesStubs(getCurrentSession) {
  localStorage.clear();

  document.body.innerHTML =
    '<button id="favoriteBtn"></button>' +
    '<div id="favoritesSection"><div id="favoritesList"></div></div>';

  globalThis.FAVORITES_KEY = FAVORITES_KEY;
  globalThis.getFavorites = () => JSON.parse(localStorage.getItem(FAVORITES_KEY) || '[]');
  globalThis.getCurrentSession = getCurrentSession;
  // snapshotSession normally stamps a fresh crypto.randomUUID() id + date; the
  // suites' fixture sessions already carry the fields we need, so a shallow
  // copy is faithful (same simplification history.test.js makes).
  globalThis.snapshotSession = (s) => ({ ...s });
  const restored = [];
  globalThis.restoreResult = (entry) => { restored.push(entry); };
  globalThis.maybeRequestConsent = () => {};
  const mirror = installSyncedMirrorStubs();

  // Real list-item.js so name-vs-× clicks exercise the production handlers.
  // Other collaborators stay stubbed.
  loadScripts('list-item', 'visit-shape', 'favorites');
  return { ...mirror, restored };
}
