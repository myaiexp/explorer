/**
 * Global stubs and row fixtures for loading visits-io.js's import path.
 *
 * storage.js, visit-shape.js and visits-io.js are non-module browser scripts;
 * load.js evaluates the real ones in index.html's order, and their other free
 * identifiers resolve to the stubs installed on globalThis.
 */

import { vi } from 'vitest';
import { loadScripts } from './load.js';
import { installToastStubs } from './toast-stubs.js';

export const NO_TOASTS = { errors: [], warnings: [], successes: [] };

export function validRow(over = {}) {
  return {
    id: 'v1',
    date: '2026-07-01T08:30:00.000Z',
    startLat: 62.24,
    startLng: 25.75,
    startLabel: 'Jyväskylä',
    destLat: 62.28,
    destLng: 25.8,
    destName: 'Harju',
    tripMode: 'round',
    distance: 4.2,
    ...over,
  };
}

/**
 * Call from beforeEach. Outbox mutations and layer renders are reported to the
 * caller, which owns the counters; returns the toast record.
 */
export function installVisitsImportStubs({ onMutate, onRender }) {
  localStorage.clear();

  globalThis.WanderSync = {
    mutate: (section, op, id, data) => onMutate({ section, op, id, data }),
  };
  globalThis.maybeRequestConsent = vi.fn();
  const toasts = installToastStubs();
  globalThis.updateVisitedCounter = vi.fn();
  globalThis.renderVisitedLayer = onRender;

  // Reloading storage per test also restores writeStoredArray after a test that
  // replaces it.
  loadScripts('storage', 'visits-io');
  return toasts;
}
