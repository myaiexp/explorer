/**
 * Global stubs, DOM fixture and star reader for loading saved-locations.js.
 *
 * saved-locations.js resolves its collaborators (syncedPut/syncedDelete,
 * maybeRequestConsent, showError/showSuccess, saveSettings) as globals at call
 * time, so they are installed before loading it via load.js. storage.js is the
 * real one, and so is buildDeleteButton: SCRIPT_DEPS pulls list-item in front of
 * saved-locations.
 */

import { vi } from 'vitest';
import { loadScripts } from './load.js';
import { installSyncedMirrorStubs } from './synced-mirror.js';
import { installToastStubs } from './toast-stubs.js';

export function starFill() {
  return document.querySelector('#saveLocationBtn svg').getAttribute('fill');
}

/** Call from beforeEach. Consent and settings-save calls go to the caller's hooks. */
export function installSavedLocationsStubs({ onConsent = () => {}, onSaveSettings = () => {} } = {}) {
  localStorage.clear();

  document.body.innerHTML =
    '<input id="location" value="">' +
    '<button id="saveLocationBtn"><svg fill="none"></svg></button>' +
    '<div id="savedLocations"></div>';

  const toasts = installToastStubs();
  globalThis.maybeRequestConsent = onConsent;
  globalThis.saveSettings = onSaveSettings;
  globalThis.prompt = vi.fn(() => 'Home');
  vi.spyOn(globalThis.crypto, 'randomUUID').mockReturnValue('sl-new');
  const mirror = installSyncedMirrorStubs();

  loadScripts('storage', 'saved-locations');
  return { ...mirror, errors: toasts.errors, successes: toasts.successes };
}
