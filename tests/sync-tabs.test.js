/**
 * Tests for sync-consent.js — a tab whose consent record is changed by another
 * tab. The record (with the account's only copy of its token) is one localStorage
 * key shared by every tab, while the auth state is per-tab memory, so a tab may
 * only write the record after re-reading it.
 */

import { describe, test, expect, vi } from 'vitest';
import {
    installSyncLifecycle, initSync, setupAccepted, mockFetch, drainFlushPump,
    acceptedRecord, accountBody, serverTrip, bearerOf,
} from './helpers/sync-harness.js';
import { jsonResponse } from './helpers/fetch-stub.js';

installSyncLifecycle();

const KEY = 'walk_cloud_backup';
const OTHER = { state: 'accepted', username: 'rugged-pine-42', token: 'tok-rp42' };
// What accept() in another tab stores: `created` says the account holds this device's rows.
const CREATED = JSON.stringify({ ...OTHER, created: true });

const record = () => JSON.parse(localStorage.getItem(KEY));
const state = () => window.WanderSync.getState();
const requests = () => global.fetch.mock.calls.map(([url, o]) => `${o.method} ${url.replace('/wander/api/', '')}`);

/** Another tab writes the record; `announce: false` is a tab the event has not reached yet. */
function otherTabStores(raw, { announce = true } = {}) {
    if (raw === null) localStorage.removeItem(KEY); else localStorage.setItem(KEY, raw);
    if (announce) window.dispatchEvent(new StorageEvent('storage', { key: KEY }));
}

function okFetch() {
    global.fetch = vi.fn(() => Promise.resolve(jsonResponse({}, { status: 204 })));
}

describe('acting on a stale anonymous state', () => {
    test('decline() keeps the account another tab enabled, and binds to it', async () => {
        await initSync();
        otherTabStores(CREATED, { announce: false });
        window.WanderSync.decline();
        expect(record()).toMatchObject(OTHER);
        expect(state()).toMatchObject(OTHER);
    });

    test('accept() binds to that account instead of creating a second one', async () => {
        await initSync();
        okFetch();
        otherTabStores(CREATED, { announce: false });
        await expect(window.WanderSync.accept()).resolves.toEqual({ skipped: 0 });
        expect(requests()).toEqual([]);
        expect(record()).toMatchObject(OTHER);
        expect(state()).toMatchObject(OTHER);
    });

    test('requestConsent() asks nothing once the device is bound', async () => {
        await initSync();
        window.WanderSyncUI = { showConsentToast: vi.fn() };
        otherTabStores(CREATED, { announce: false });
        await expect(window.WanderSync.requestConsent()).resolves.toBe('accepted');
        expect(window.WanderSyncUI.showConsentToast).not.toHaveBeenCalled();
    });

    test('mutate() queues for that account instead of dropping the change', async () => {
        await initSync();
        okFetch();
        otherTabStores(CREATED, { announce: false });
        window.WanderSync.mutate('visits', 'put', 'v1', { id: 'v1' });
        await drainFlushPump();
        expect(requests()).toEqual(['PUT rugged-pine-42/visits/v1']);
        expect(bearerOf(global.fetch.mock.calls[0][1])).toBe('Bearer tok-rp42');
    });
});

describe('storage event', () => {
    test('binds the tab, fires state-change and drains the queue', async () => {
        await initSync();
        okFetch();
        localStorage.setItem('walk_sync_outbox', JSON.stringify([{ section: 'visits', op: 'delete', id: 'x' }]));
        const onChange = vi.fn();
        window.addEventListener('wander-sync-state-change', onChange);
        otherTabStores(CREATED);
        window.removeEventListener('wander-sync-state-change', onChange);
        expect(state()).toMatchObject(OTHER);
        expect(onChange).toHaveBeenCalledTimes(1);
        await drainFlushPump();
        expect(requests()).toEqual(['DELETE rugged-pine-42/visits/x']);
    });

    test('follows a decline, a deletion and a switch made in another tab', async () => {
        await initSync();
        otherTabStores(JSON.stringify({ state: 'declined' }));
        expect(state().state).toBe('declined');
        otherTabStores(CREATED);
        otherTabStores(acceptedRecord('quiet-lake-7', 'tok-ql7'));
        expect(state()).toMatchObject({ username: 'quiet-lake-7', token: 'tok-ql7' });
        const replaceSpy = vi.spyOn(history, 'replaceState');
        otherTabStores(null);
        expect(state()).toMatchObject({ state: 'anonymous', username: null, token: null });
        // The address bar still named the deleted account.
        expect(replaceSpy).toHaveBeenCalledWith(null, '', '/wander/');
    });

    test('an unrelated key, or an unchanged record, changes nothing', async () => {
        await setupAccepted('rugged-pine-42');
        const onChange = vi.fn();
        window.addEventListener('wander-sync-state-change', onChange);
        window.dispatchEvent(new StorageEvent('storage', { key: 'walk_visits' }));
        window.dispatchEvent(new StorageEvent('storage', { key: KEY }));
        window.removeEventListener('wander-sync-state-change', onChange);
        expect(onChange).not.toHaveBeenCalled();
    });

    test('a token known only from the link survives a record that has none', async () => {
        await initSync({
            path: '/wander/rugged-pine-42', hash: '#t=tok-rp42',
            stored: { [KEY]: JSON.stringify({ state: 'accepted', username: 'rugged-pine-42' }) },
            routes: { '/wander/api/rugged-pine-42': accountBody() },
        });
        window.dispatchEvent(new StorageEvent('storage', { key: KEY }));
        expect(state().token).toBe('tok-rp42');
    });

    test('a destroyed instance no longer listens', async () => {
        await initSync();
        const old = window.WanderSync;
        old._destroy();
        otherTabStores(CREATED);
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
        expect(requests()).toEqual([]);

        otherTabStores(CREATED);
        await drainFlushPump();
        expect(requests()).toEqual([
            'PUT rugged-pine-42/visits/kept', 'DELETE rugged-pine-42/visits/gone',
        ]);
        expect(JSON.parse(global.fetch.mock.calls[0][1].body).id).toBe('kept');
    });

    // The local rows are now that account's, some without their geometry; sending
    // them back would overwrite the full copy in the cloud.
    test('are forgotten when the other tab loaded an existing account from a link', async () => {
        await initSync({ stored: { walk_visits: JSON.stringify(rows) } });
        okFetch();
        window.WanderSync.mutate('visits', 'put', 'kept', rows[0]);
        otherTabStores(JSON.stringify(OTHER));
        await drainFlushPump();
        expect(requests()).toEqual([]);
        expect(state()).toMatchObject(OTHER);
    });
});

describe('two tabs racing', () => {
    // Parks the import of an accept() in this tab until release(status).
    function parkImport() {
        const parked = Promise.withResolvers();
        global.fetch = vi.fn((url) => {
            if (url.endsWith('/accounts')) {
                return Promise.resolve(jsonResponse({ username: 'quiet-lake-7', token: 'tok-ql7' }));
            }
            return url.endsWith('/import') ? parked.promise : Promise.resolve(jsonResponse({}, { status: 204 }));
        });
        return (status) => parked.resolve(jsonResponse({}, { status }));
    }

    test.each([204, 500])('the slower accept() yields to the stored account (import %i)', async (status) => {
        await initSync();
        const release = parkImport();
        const accepting = window.WanderSync.accept();
        await drainFlushPump();
        window.WanderSync.mutate('visits', 'delete', 'mid-import');
        otherTabStores(CREATED);
        release(status);
        await expect(accepting).resolves.toEqual({ skipped: 0 });
        await drainFlushPump();

        expect(record()).toMatchObject(OTHER);
        expect(state()).toMatchObject(OTHER);
        // The surplus account is deleted with its own token, and the change made
        // during the import goes to the account that won.
        const sent = global.fetch.mock.calls.filter(([, o]) => o.method === 'DELETE')
            .map(([url, o]) => [url, bearerOf(o)]);
        expect(sent).toEqual([
            ['/wander/api/quiet-lake-7', 'Bearer tok-ql7'],
            ['/wander/api/rugged-pine-42/visits/mid-import', 'Bearer tok-rp42'],
        ]);
    });

    test('deleteAccount() leaves a record that names a different account by then', async () => {
        await setupAccepted('quiet-lake-7');
        global.fetch = vi.fn(() => {
            otherTabStores(JSON.stringify(OTHER));
            return Promise.resolve(jsonResponse({}, { status: 204 }));
        });
        await window.WanderSync.deleteAccount();
        expect(record()).toEqual(OTHER);
        expect(state()).toMatchObject(OTHER);
    });

    test.each([
        ['a different account', OTHER],
        ['a new token for the same account', { state: 'accepted', username: 'quiet-lake-7', token: 'tok-new' }],
    ])('deleteAccount() refused with 401 binds to %s stored by then', async (_, stored) => {
        await setupAccepted('quiet-lake-7');
        global.fetch = vi.fn(() => {
            otherTabStores(JSON.stringify(stored), { announce: false });
            return Promise.resolve(jsonResponse({}, { status: 401 }));
        });
        await expect(window.WanderSync.deleteAccount()).rejects.toThrow(/401/);
        expect(record()).toEqual(stored);
        expect(state()).toMatchObject(stored);
    });

    test('loading a link does not replace an account enabled while its prompt was open', async () => {
        const visits = JSON.stringify([serverTrip({ id: 'mine' })]);
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        vi.spyOn(window, 'confirm').mockImplementation(() => {
            otherTabStores(CREATED, { announce: false });
            return true;
        });
        await initSync({
            path: '/wander/quiet-lake-7', hash: '#t=tok-ql7',
            stored: { walk_visits: visits },
            routes: { '/wander/api/quiet-lake-7': accountBody() },
        });
        expect(record()).toMatchObject(OTHER);
        expect(state()).toMatchObject(OTHER);
        expect(JSON.parse(localStorage.getItem('walk_visits'))[0].id).toBe('mine');
    });

    test('a queued change is never sent to the account another tab switched away from', async () => {
        await setupAccepted('quiet-lake-7');
        okFetch();
        window.WanderSync.mutate('visits', 'delete', 'x');
        otherTabStores(JSON.stringify(OTHER), { announce: false });
        await drainFlushPump();
        expect(requests()).toEqual(['DELETE rugged-pine-42/visits/x']);
    });
});

test('a change made while a link download fails still reaches the account already bound', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    mockFetch({});
    const routed = global.fetch;
    global.fetch = vi.fn((url, o) => {
        if (o.method === 'GET') {
            window.WanderSync.mutate('visits', 'delete', 'x');
            return Promise.resolve(jsonResponse({}, { status: 500 }));
        }
        return routed(url, o);
    });
    await initSync({
        path: '/wander/quiet-lake-7', hash: '#t=tok-ql7',
        stored: { [KEY]: JSON.stringify(OTHER) },
    });
    await drainFlushPump();
    expect(requests()).toContain('DELETE rugged-pine-42/visits/x');
});

// Another tab switches the device to OTHER (clearing the queue) while this one,
// bound to quiet-lake-7, is still downloading an account in init().
describe('switched by another tab during init()', () => {
    async function switchedDuringGet(page, reply) {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        vi.spyOn(window, 'confirm').mockReturnValue(true);
        global.fetch = vi.fn((url, o) => {
            if (o.method !== 'GET') return Promise.resolve(jsonResponse({}, { status: 204 }));
            window.WanderSync.mutate('visits', 'delete', 'before');
            otherTabStores(JSON.stringify(OTHER));
            localStorage.removeItem('walk_sync_outbox');
            window.WanderSync.mutate('visits', 'delete', 'after');
            return Promise.resolve(reply);
        });
        await initSync({ stored: { [KEY]: acceptedRecord('quiet-lake-7', 'tok-ql7') }, ...page });
        await drainFlushPump();
        expect(state()).toMatchObject(OTHER);
        expect(requests().filter((r) => !r.startsWith('GET'))).toEqual([]);
    }

    test('its own account: neither its rows nor its changes reach the new one', async () => {
        await switchedDuringGet({ path: '/wander/quiet-lake-7' },
            jsonResponse(accountBody({ visits: [serverTrip({ id: 'old-account' })] })));
        expect(JSON.parse(localStorage.getItem('walk_visits') || '[]')).toEqual([]);
    });

    test('a link that then fails to load: its changes do not reach the new account', async () => {
        await switchedDuringGet({ path: '/wander/calm-hill-3', hash: '#t=tok-ch3' },
            jsonResponse({}, { status: 500 }));
    });
});
