/**
 * Tests for sync.js — the consent state machine and public API.
 *
 * Scope: init on a device's own stored record, decline/requestConsent, and
 * mutate's accepted-state gate. Adopting or switching to a link's account is in
 * sync-adopt.test.js, deleteAccount in sync-delete.test.js and the URL prefixes in
 * sync-url-prefix.test.js. The sibling modules sync.js composes have their own
 * suites — sync-accept.test.js (account creation + first upload), sync-tabs.test.js
 * (another tab changing the consent record), sync-flush.test.js (durable outbox),
 * sync-flush-backoff.test.js (retry and drain) and sync-sections.test.js (merge) —
 * so a change to one has one obvious place to look. Realm bootstrap lives in helpers/sync-harness.js.
 */

import { describe, test, expect, vi } from 'vitest';
import {
    installSyncLifecycle, drainFlushPump, setupAnonymous, serverTrip, seedSync, initSync,
    acceptedRecord, accountBody, OUTBOX_KEY, createAccountRoutes, boundPage, storedSection,
    consentRecord, onStateChange,
} from './helpers/sync-harness.js';

installSyncLifecycle();

// ── WanderSync.init ─────────────────────────────────────────────────────────

describe('WanderSync.init', () => {
    test('anonymous when no flag and no URL segment', async () => {
        await initSync();
        expect(window.WanderSync.getState().state).toBe('anonymous');
    });

    test('accepted when flag matches URL segment and merges server data', async () => {
        await initSync(boundPage({
            stored: { walk_visits: JSON.stringify([serverTrip({ id: 'local-1' })]) },
            reply: accountBody({ visits: [serverTrip({ id: 'server-1' })] }),
        }));
        expect(window.WanderSync.getState()).toMatchObject({ state: 'accepted', username: 'rugged-pine-42' });
        expect(storedSection('walk_visits').map((v) => v.id).sort()).toEqual(['local-1', 'server-1']);
    });

    test('corrupt walk_cloud_backup JSON stays anonymous without throwing or fetching', async () => {
        // Truncated or hand-edited consent blob: JSON.parse throws, read() in
        // sync-consent.js returns null, and init treats the device as anonymous.
        // settings.test.js / storage.test.js pin the same '{not json' shape for
        // their keys; without this, a parse throw here would skip first paint.
        const fetchSpy = vi.fn();
        global.fetch = fetchSpy;
        await expect(initSync({ stored: { walk_cloud_backup: '{not json' } })).resolves.toBeUndefined();
        expect(fetchSpy).not.toHaveBeenCalled();
        expect(window.WanderSync.getState()).toMatchObject({
            state: 'anonymous', username: null, token: null,
        });
    });

    test('declined flag with no URL segment stays declined', async () => {
        await initSync({ stored: { walk_cloud_backup: JSON.stringify({ state: 'declined' }) } });
        expect(window.WanderSync.getState().state).toBe('declined');
    });

    // init Case 1: accepted flag + no URL segment → silently restore
    // accepted state/username/token with NO network call.
    test('accepted flag with no URL segment restores state and username without fetching', async () => {
        const fetchSpy = vi.fn();
        global.fetch = fetchSpy;
        await initSync({
            stored: { walk_cloud_backup: acceptedRecord('rugged-pine-42', 'tok-rp42') },
        });
        expect(fetchSpy).not.toHaveBeenCalled();
        expect(window.WanderSync.getState()).toMatchObject({
            state: 'accepted', username: 'rugged-pine-42', token: 'tok-rp42',
        });
    });

    // init Case 2 (URL matches stored user) — server returns 500. State is set
    // BEFORE the fetch, so a non-ok GET must leave it 'accepted', skip the merge,
    // and not throw.
    test('Case 2: server 500 during merge keeps accepted state and leaves local data untouched', async () => {
        await expect(initSync(boundPage({
            stored: { walk_visits: JSON.stringify([{ id: 'local-1' }]) },
            reply: { status: 500 },
        }))).resolves.toBeUndefined();
        expect(window.WanderSync.getState()).toMatchObject({ state: 'accepted', username: 'rugged-pine-42' });
        // merge runs only inside the res.ok branch → local row survives unchanged
        expect(storedSection('walk_visits')).toEqual([{ id: 'local-1' }]);
    });
});

// ── restored backup invisible until reload ────────────────────────────
// init Case 2's own-device merge rewrites localStorage but historically fired no
// wander-sync-state-change event, so app.js never re-rendered the merged rows —
// a restored backup stayed invisible until a manual reload. The merge path now
// fires the event on success (via loadAccount's onSuccess = fireStateChange) so
// the app.js refreshDataViews hook runs; a failed GET must NOT fire it.

describe('init Case 2 merge fires state-change so the UI re-renders', () => {

    test('own-device merge dispatches wander-sync-state-change on success', async () => {
        const eventSpy = onStateChange();
        await initSync(boundPage({
            reply: accountBody({
                visits: [serverTrip({ id: 'server-1', updatedAt: '2024-06-01T00:00:00Z' })],
            }),
        }));
        expect(eventSpy).toHaveBeenCalled();
    });

    test('a failed merge GET does NOT fire state-change (fires only on success)', async () => {
        const eventSpy = onStateChange();
        await initSync(boundPage({ reply: { status: 500 } }));
        expect(eventSpy).not.toHaveBeenCalled();
    });
});

// ── WanderSync.mutate — the accepted-state gate ─────────────────────────────
// mutate's only job in this module is the gate; everything past it belongs to the
// flush worker and is covered in the sync-flush*.test.js suites.

describe('WanderSync.mutate gating', () => {
    test('no-op when anonymous', async () => {
        setupAnonymous();
        const fetchSpy = vi.fn();
        global.fetch = fetchSpy;
        window.WanderSync.mutate('visits', 'put', 'uuid-1', { id: 'uuid-1' });
        await drainFlushPump();
        expect(fetchSpy).not.toHaveBeenCalled();
        expect(localStorage.getItem(OUTBOX_KEY)).toBeNull();
    });

    test('no-op when declined', async () => {
        await initSync({ stored: { walk_cloud_backup: JSON.stringify({ state: 'declined' }) } });
        const fetchSpy = vi.fn();
        global.fetch = fetchSpy;
        window.WanderSync.mutate('visits', 'put', 'uuid-1', { id: 'uuid-1' });
        await drainFlushPump();
        expect(fetchSpy).not.toHaveBeenCalled();
        // The pump sends nothing while declined, so only the queue shows whether the change was kept.
        expect(localStorage.getItem(OUTBOX_KEY)).toBeNull();
    });
});

// ── WanderSync.decline ─────────────────────────────────────────────────────

describe('WanderSync.decline', () => {
    test('sets declined flag and fires state-change event', () => {
        seedSync();
        const eventSpy = onStateChange();
        window.WanderSync.decline();
        expect(window.WanderSync.getState().state).toBe('declined');
        expect(consentRecord()).toEqual({ state: 'declined' });
        expect(eventSpy).toHaveBeenCalled();
    });
});

// ── WanderSync.requestConsent ──────────────────────────────────────────────

describe('WanderSync.requestConsent', () => {
    test('falls back to window.confirm when no WanderSyncUI hook', async () => {
        seedSync({
            routes: createAccountRoutes(),
        });
        vi.spyOn(window, 'confirm').mockReturnValue(true);
        const result = await window.WanderSync.requestConsent();
        expect(result).toBe('accepted');
    });

    test('cancelling that dialog is remembered, so the next save does not ask again', async () => {
        seedSync();
        vi.spyOn(window, 'confirm').mockReturnValue(false);
        await expect(window.WanderSync.requestConsent()).resolves.toBe('declined');
        expect(window.WanderSync.getState().state).toBe('declined');
        expect(consentRecord()).toEqual({ state: 'declined' });
    });

    test('uses WanderSyncUI.showConsentToast when registered', async () => {
        seedSync();
        window.WanderSyncUI = {
            showConsentToast: vi.fn(() => Promise.resolve('declined')),
        };
        const result = await window.WanderSync.requestConsent();
        expect(window.WanderSyncUI.showConsentToast).toHaveBeenCalled();
        expect(result).toBe('declined');
    });
});
