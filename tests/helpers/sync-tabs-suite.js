/**
 * Shared setup for the two-tab consent suites (sync-tabs.test.js and
 * sync-tabs-race.test.js): the record another tab writes.
 */

import { vi } from 'vitest';
import { jsonResponse } from './fetch-stub.js';

export const KEY = 'walk_cloud_backup';
export const OTHER = { state: 'accepted', username: 'rugged-pine-42', token: 'tok-rp42' };
// What accept() in another tab stores: `created` says the account holds this device's rows.
export const CREATED = JSON.stringify({ ...OTHER, created: true });

export const state = () => window.WanderSync.getState();

/** Another tab writes the record; `announce: false` is a tab the event has not reached yet. */
export function otherTabStores(raw, { announce = true } = {}) {
    if (raw === null) localStorage.removeItem(KEY); else localStorage.setItem(KEY, raw);
    if (announce) window.dispatchEvent(new StorageEvent('storage', { key: KEY }));
}

export function okFetch() {
    global.fetch = vi.fn(() => Promise.resolve(jsonResponse({}, { status: 204 })));
}
