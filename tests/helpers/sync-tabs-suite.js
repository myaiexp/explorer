/**
 * Shared setup for the suites where another tab writes the consent record
 * (sync-tabs, sync-tabs-race and sync-adopt-changes).
 */

import { vi } from 'vitest';
import { jsonResponse } from './fetch-stub.js';
import { ACCOUNT } from './sync-harness.js';

/** The localStorage key of the consent record. */
export const CONSENT_KEY = 'walk_cloud_backup';
/** The consent record of a device bound to ACCOUNT, parsed. */
export const ACCOUNT_RECORD = { state: 'accepted', ...ACCOUNT };
/**
 * The stored string accept() leaves in another tab: `created` says the account
 * holds this device's rows.
 */
export const CREATED_RECORD_JSON = JSON.stringify({ ...ACCOUNT_RECORD, created: true });

export const state = () => window.WanderSync.getState();

/** Another tab writes the record; `announce: false` is a tab the event has not reached yet. */
export function otherTabStores(raw, { announce = true } = {}) {
    if (raw === null) localStorage.removeItem(CONSENT_KEY); else localStorage.setItem(CONSENT_KEY, raw);
    if (announce) window.dispatchEvent(new StorageEvent('storage', { key: CONSENT_KEY }));
}

export function okFetch() {
    global.fetch = vi.fn(() => Promise.resolve(jsonResponse({}, { status: 204 })));
}
