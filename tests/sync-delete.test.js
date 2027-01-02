/**
 * Tests for sync.js deleteAccount (sync-delete.js) — what a deleted, refused or
 * failed DELETE leaves on the device. A delete racing another tab is in
 * sync-tabs-race.test.js.
 */

import { describe, test, expect, vi } from 'vitest';
import {
    installSyncLifecycle, mockFetch, parkRequest, setupAnonymous, setupAccepted, serverTrip, initSync,
    setLocation, acceptedRecord, OUTBOX_KEY, outboxOf, onStateChange,
} from './helpers/sync-harness.js';

installSyncLifecycle();

// ── WanderSync.deleteAccount ───────────────────────────────────────────────

describe('WanderSync.deleteAccount', () => {
    test('clears flag, outbox, strips URL, fires state-change', async () => {
        await setupAccepted('rugged-pine-42');
        localStorage.setItem(OUTBOX_KEY, outboxOf(['visits', 'put', 'x']));
        mockFetch({ 'DELETE /wander/api/rugged-pine-42': { status: 204 } });
        const replaceSpy = vi.spyOn(history, 'replaceState');
        const eventSpy = onStateChange();
        await expect(window.WanderSync.deleteAccount()).resolves.toBe('deleted');
        expect(window.WanderSync.getState()).toMatchObject({ state: 'anonymous', username: null, token: null });
        expect(localStorage.getItem('walk_cloud_backup')).toBeNull();
        expect(localStorage.getItem(OUTBOX_KEY)).toBeNull();
        expect(replaceSpy).toHaveBeenCalledWith(null, '', '/wander/');
        expect(eventSpy).toHaveBeenCalled();
    });

    test('rejects on server 500 and does not clear local state', async () => {
        await setupAccepted('rugged-pine-42');
        mockFetch({ 'DELETE /wander/api/rugged-pine-42': { status: 500 } });
        await expect(window.WanderSync.deleteAccount()).rejects.toThrow();
        expect(localStorage.getItem('walk_cloud_backup')).not.toBeNull();
        expect(window.WanderSync.getState()).toMatchObject({ state: 'accepted', username: 'rugged-pine-42' });
    });

    test('a 401 unbinds this device, keeps its walks, and reports it as disconnected', async () => {
        await setupAccepted('rugged-pine-42');
        const visits = JSON.stringify([serverTrip({ id: 'mine' })]);
        localStorage.setItem('walk_visits', visits);
        localStorage.setItem(OUTBOX_KEY, outboxOf(['visits', 'put', 'mine']));
        mockFetch({ 'DELETE /wander/api/rugged-pine-42': { status: 401 } });
        const replaceSpy = vi.spyOn(history, 'replaceState');
        await expect(window.WanderSync.deleteAccount()).resolves.toBe('disconnected');
        expect(window.WanderSync.getState()).toMatchObject({ state: 'anonymous', username: null, token: null });
        expect(localStorage.getItem('walk_cloud_backup')).toBeNull();
        expect(localStorage.getItem(OUTBOX_KEY)).toBeNull();
        expect(localStorage.getItem('walk_visits')).toBe(visits);
        expect(replaceSpy).toHaveBeenCalledWith(null, '', '/wander/');
    });

    test('a 401 disconnects a device whose record has no token', async () => {
        await initSync({
            stored: { walk_cloud_backup: JSON.stringify({ state: 'accepted', username: 'rugged-pine-42' }) },
            routes: { 'DELETE /wander/api/rugged-pine-42': { status: 401 } },
        });
        await expect(window.WanderSync.deleteAccount()).resolves.toBe('disconnected');
        expect(window.WanderSync.getState().state).toBe('anonymous');
        expect(localStorage.getItem('walk_cloud_backup')).toBeNull();
    });

    test('a 401 that arrives after another tab disconnected is reported as disconnected', async () => {
        await setupAccepted('rugged-pine-42');
        const { started, release } = parkRequest({ method: 'DELETE' });
        const deleting = window.WanderSync.deleteAccount();
        await started;
        localStorage.removeItem('walk_cloud_backup');
        release({ status: 401 });
        await expect(deleting).resolves.toBe('disconnected');
        expect(window.WanderSync.getState().state).toBe('anonymous');
    });

    test('a 401 to the token of a link still being loaded keeps the stored account', async () => {
        // An account switch holds the new link's token while it downloads, so the
        // refusal says nothing about the account in the record.
        const stored = acceptedRecord('quiet-lake-7', 'tok-ql7');
        await initSync({
            stored: { walk_cloud_backup: stored },
        });
        setLocation('/wander/rugged-pine-42', '#t=tok-rp42');
        vi.spyOn(window, 'confirm').mockReturnValue(true);
        const { started, release } = parkRequest({
            method: 'GET', path: '/wander/api/rugged-pine-42', routes: { '*': { status: 401 } },
        });
        const switching = window.WanderSync.init();
        await started;
        await expect(window.WanderSync.deleteAccount()).rejects.toThrow(/401/);
        expect(localStorage.getItem('walk_cloud_backup')).toBe(stored);
        release({ status: 401 });
        await switching;
        expect(window.WanderSync.getState()).toMatchObject({
            state: 'accepted', username: 'quiet-lake-7', token: 'tok-ql7',
        });
    });

    test('resolves without fetching when anonymous', async () => {
        setupAnonymous();
        const fetchSpy = vi.fn();
        global.fetch = fetchSpy;
        await expect(window.WanderSync.deleteAccount()).resolves.toBeUndefined();
        expect(fetchSpy).not.toHaveBeenCalled();
    });
});
