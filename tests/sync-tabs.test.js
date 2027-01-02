/**
 * Tests for sync-consent.js — a tab whose consent record is changed by another
 * tab. The record (with the account's only copy of its token) is one localStorage
 * key shared by every tab, while the auth state is per-tab memory, so a tab may
 * only write the record after re-reading it. Operations in flight while the record
 * changes are in sync-tabs-race.test.js.
 */

import { describe, test, expect, vi } from 'vitest';
import {
    installSyncLifecycle, initSync, setupAccepted, okFetch, drainFlushPump, acceptedRecord,
    linkPage, serverTrip, OUTBOX_KEY, outboxOf, sentRequests, sentRoutes, consentRecord,
    onStateChange, createAccountRoutes,
} from './helpers/sync-harness.js';
import {
    CONSENT_KEY, ACCOUNT_RECORD, CREATED_RECORD_JSON, state, otherTabStores,
} from './helpers/sync-tabs-suite.js';

installSyncLifecycle();

describe('acting on a stale anonymous state', () => {
    test('decline() keeps the account another tab enabled, and binds to it', async () => {
        await initSync();
        otherTabStores(CREATED_RECORD_JSON, { announce: false });
        window.WanderSync.decline();
        expect(consentRecord()).toMatchObject(ACCOUNT_RECORD);
        expect(state()).toMatchObject(ACCOUNT_RECORD);
    });

    test('accept() binds to that account instead of creating a second one', async () => {
        await initSync();
        okFetch();
        otherTabStores(CREATED_RECORD_JSON, { announce: false });
        await expect(window.WanderSync.accept()).resolves.toEqual({ skipped: 0 });
        expect(sentRoutes()).toEqual([]);
        expect(consentRecord()).toMatchObject(ACCOUNT_RECORD);
        expect(state()).toMatchObject(ACCOUNT_RECORD);
    });

    test('requestConsent() asks nothing once the device is bound', async () => {
        await initSync();
        window.WanderSyncUI = { showConsentToast: vi.fn() };
        otherTabStores(CREATED_RECORD_JSON, { announce: false });
        await expect(window.WanderSync.requestConsent()).resolves.toBe('accepted');
        expect(window.WanderSyncUI.showConsentToast).not.toHaveBeenCalled();
    });

    test('mutate() queues for that account instead of dropping the change', async () => {
        await initSync();
        okFetch();
        otherTabStores(CREATED_RECORD_JSON, { announce: false });
        window.WanderSync.mutate('visits', 'put', 'v1', { id: 'v1' });
        await drainFlushPump();
        expect(sentRequests()).toMatchObject([
            { method: 'PUT', path: '/wander/api/rugged-pine-42/visits/v1', bearer: 'Bearer tok-rp42' },
        ]);
    });
});

describe('storage event', () => {
    test('binds the tab, fires state-change and drains the queue', async () => {
        await initSync();
        okFetch();
        localStorage.setItem(OUTBOX_KEY, outboxOf(['visits', 'delete', 'x']));
        const onChange = onStateChange();
        otherTabStores(CREATED_RECORD_JSON);
        expect(state()).toMatchObject(ACCOUNT_RECORD);
        expect(onChange).toHaveBeenCalledTimes(1);
        await drainFlushPump();
        expect(sentRoutes()).toEqual(['DELETE /wander/api/rugged-pine-42/visits/x']);
    });

    test('follows a decline, a deletion and a switch made in another tab', async () => {
        await initSync();
        otherTabStores(JSON.stringify({ state: 'declined' }));
        expect(state().state).toBe('declined');
        otherTabStores(CREATED_RECORD_JSON);
        otherTabStores(acceptedRecord('quiet-lake-7', 'tok-ql7'));
        expect(state()).toMatchObject({ username: 'quiet-lake-7', token: 'tok-ql7' });
        const replaceSpy = vi.spyOn(history, 'replaceState');
        otherTabStores(null);
        expect(state()).toMatchObject({ state: 'anonymous', username: null, token: null });
        // The address bar still named the deleted account.
        expect(replaceSpy).toHaveBeenCalledWith(null, '', '/wander/');
    });

    // While accept() runs the tab does not follow. That has to end with it, or this
    // tab would keep queueing its changes under an account the device has left.
    test('is followed again after this tab created the account itself', async () => {
        await initSync({ routes: { ...createAccountRoutes({ username: 'quiet-lake-7', token: 'tok-ql7' }), '*': { status: 204 } } });
        await window.WanderSync.accept();
        expect(state().username).toBe('quiet-lake-7');

        otherTabStores(JSON.stringify(ACCOUNT_RECORD));
        expect(state()).toMatchObject(ACCOUNT_RECORD);
        window.WanderSync.mutate('visits', 'delete', 'x');
        await drainFlushPump();
        expect(sentRoutes({ method: 'DELETE' })).toEqual(['DELETE /wander/api/rugged-pine-42/visits/x']);
    });

    test('an unrelated key, or an unchanged record, changes nothing', async () => {
        await setupAccepted('rugged-pine-42');
        const onChange = onStateChange();
        window.dispatchEvent(new StorageEvent('storage', { key: 'walk_visits' }));
        window.dispatchEvent(new StorageEvent('storage', { key: CONSENT_KEY }));
        expect(onChange).not.toHaveBeenCalled();
    });

    test('a token known only from the link survives a record that has none', async () => {
        await initSync(linkPage({
            stored: { [CONSENT_KEY]: JSON.stringify({ state: 'accepted', username: 'rugged-pine-42' }) },
        }));
        window.dispatchEvent(new StorageEvent('storage', { key: CONSENT_KEY }));
        expect(state().token).toBe('tok-rp42');
    });

    test('a tab that had no account keeps its address, with the route in it', async () => {
        await initSync({ hash: '#r=shared-route' });
        okFetch();
        const replaceState = vi.spyOn(history, 'replaceState');
        otherTabStores(CREATED_RECORD_JSON);
        expect(state()).toMatchObject(ACCOUNT_RECORD);
        expect(replaceState).not.toHaveBeenCalled();
    });

    test('a destroyed instance no longer listens', async () => {
        await initSync();
        const old = window.WanderSync;
        old._destroy();
        otherTabStores(CREATED_RECORD_JSON);
        expect(old.getState().state).toBe('anonymous');
    });
});

describe('changes made here while another tab was creating the account', () => {
    const rows = [serverTrip({ id: 'kept' })];

    test('are queued once the account exists: a put for a stored row, a delete for a removed one', async () => {
        await initSync({ stored: { walk_visits: JSON.stringify(rows) } });
        okFetch();
        window.WanderSync.mutate('visits', 'put', 'kept', rows[0]);
        window.WanderSync.mutate('visits', 'put', 'gone', { id: 'gone' });
        window.WanderSync.mutate('visits', 'delete', 'gone');
        await drainFlushPump();
        expect(sentRoutes()).toEqual([]);

        otherTabStores(CREATED_RECORD_JSON);
        await drainFlushPump();
        expect(sentRoutes()).toEqual([
            'PUT /wander/api/rugged-pine-42/visits/kept', 'DELETE /wander/api/rugged-pine-42/visits/gone',
        ]);
        expect(sentRequests()[0].body.id).toBe('kept');
    });

    // The local rows are now that account's, some without their geometry; sending
    // them back would overwrite the full copy in the cloud.
    test('are forgotten when the other tab loaded an existing account from a link', async () => {
        await initSync({ stored: { walk_visits: JSON.stringify(rows) } });
        okFetch();
        window.WanderSync.mutate('visits', 'put', 'kept', rows[0]);
        otherTabStores(JSON.stringify(ACCOUNT_RECORD));
        await drainFlushPump();
        expect(sentRoutes()).toEqual([]);
        expect(state()).toMatchObject(ACCOUNT_RECORD);
    });
});
