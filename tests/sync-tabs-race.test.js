/**
 * Tests for sync-consent.js when another tab changes the consent record while
 * this one has a request or a prompt in flight: accept, deleteAccount, a link
 * load, init() and a queued change.
 */

import { describe, test, expect, vi } from 'vitest';
import {
    installSyncLifecycle, initSync, setupAccepted, mockFetch, drainFlushPump, acceptedRecord,
    accountBody, serverTrip, OUTBOX_KEY, sentRequests, sentRoutes, storedSection, consentRecord,
} from './helpers/sync-harness.js';
import { jsonResponse } from './helpers/fetch-stub.js';
import {
    CONSENT_KEY, ACCOUNT_RECORD, CREATED_RECORD_JSON, state, otherTabStores, okFetch,
} from './helpers/sync-tabs-suite.js';

installSyncLifecycle();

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
        otherTabStores(CREATED_RECORD_JSON);
        release(status);
        await expect(accepting).resolves.toEqual({ skipped: 0 });
        await drainFlushPump();

        expect(consentRecord()).toMatchObject(ACCOUNT_RECORD);
        expect(state()).toMatchObject(ACCOUNT_RECORD);
        // The surplus account is deleted with its own token, and the change made
        // during the import goes to the account that won.
        expect(sentRequests({ method: 'DELETE' })).toMatchObject([
            { path: '/wander/api/quiet-lake-7', bearer: 'Bearer tok-ql7' },
            { path: '/wander/api/rugged-pine-42/visits/mid-import', bearer: 'Bearer tok-rp42' },
        ]);
    });

    test('deleteAccount() leaves a record that names a different account by then', async () => {
        await setupAccepted('quiet-lake-7');
        global.fetch = vi.fn(() => {
            otherTabStores(JSON.stringify(ACCOUNT_RECORD));
            return Promise.resolve(jsonResponse({}, { status: 204 }));
        });
        await window.WanderSync.deleteAccount();
        expect(consentRecord()).toEqual(ACCOUNT_RECORD);
        expect(state()).toMatchObject(ACCOUNT_RECORD);
    });

    test.each([
        ['a different account', ACCOUNT_RECORD],
        ['a new token for the same account', { state: 'accepted', username: 'quiet-lake-7', token: 'tok-new' }],
    ])('deleteAccount() refused with 401 binds to %s stored by then', async (_, stored) => {
        await setupAccepted('quiet-lake-7');
        global.fetch = vi.fn(() => {
            otherTabStores(JSON.stringify(stored), { announce: false });
            return Promise.resolve(jsonResponse({}, { status: 401 }));
        });
        await expect(window.WanderSync.deleteAccount()).rejects.toThrow(/401/);
        expect(consentRecord()).toEqual(stored);
        expect(state()).toMatchObject(stored);
    });

    test('loading a link does not replace an account enabled while its prompt was open', async () => {
        const visits = JSON.stringify([serverTrip({ id: 'mine' })]);
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        vi.spyOn(window, 'confirm').mockImplementation(() => {
            otherTabStores(CREATED_RECORD_JSON, { announce: false });
            return true;
        });
        await initSync({
            path: '/wander/quiet-lake-7', hash: '#t=tok-ql7',
            stored: { walk_visits: visits },
            routes: { '/wander/api/quiet-lake-7': accountBody() },
        });
        expect(consentRecord()).toMatchObject(ACCOUNT_RECORD);
        expect(state()).toMatchObject(ACCOUNT_RECORD);
        expect(storedSection('walk_visits')[0].id).toBe('mine');
    });

    test('a queued change is never sent to the account another tab switched away from', async () => {
        await setupAccepted('quiet-lake-7');
        okFetch();
        window.WanderSync.mutate('visits', 'delete', 'x');
        otherTabStores(JSON.stringify(ACCOUNT_RECORD), { announce: false });
        await drainFlushPump();
        expect(sentRoutes()).toEqual(['DELETE /wander/api/rugged-pine-42/visits/x']);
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
        stored: { [CONSENT_KEY]: JSON.stringify(ACCOUNT_RECORD) },
    });
    await drainFlushPump();
    expect(sentRoutes()).toContain('DELETE /wander/api/rugged-pine-42/visits/x');
});

// Another tab switches the device to ACCOUNT (clearing the queue) while this one,
// bound to quiet-lake-7, is still downloading an account in init().
describe('switched by another tab during init()', () => {
    async function switchedDuringGet(page, reply) {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        vi.spyOn(window, 'confirm').mockReturnValue(true);
        global.fetch = vi.fn((url, o) => {
            if (o.method !== 'GET') return Promise.resolve(jsonResponse({}, { status: 204 }));
            window.WanderSync.mutate('visits', 'delete', 'before');
            otherTabStores(JSON.stringify(ACCOUNT_RECORD));
            localStorage.removeItem(OUTBOX_KEY);
            window.WanderSync.mutate('visits', 'delete', 'after');
            return Promise.resolve(reply);
        });
        await initSync({ stored: { [CONSENT_KEY]: acceptedRecord('quiet-lake-7', 'tok-ql7') }, ...page });
        await drainFlushPump();
        expect(state()).toMatchObject(ACCOUNT_RECORD);
        expect(sentRoutes().filter((r) => !r.startsWith('GET'))).toEqual([]);
    }

    test('its own account: neither its rows nor its changes reach the new one', async () => {
        await switchedDuringGet({ path: '/wander/quiet-lake-7' },
            jsonResponse(accountBody({ visits: [serverTrip({ id: 'old-account' })] })));
        expect(storedSection('walk_visits')).toEqual([]);
    });

    test('a link that then fails to load: its changes do not reach the new account', async () => {
        await switchedDuringGet({ path: '/wander/calm-hill-3', hash: '#t=tok-ch3' },
            jsonResponse({}, { status: 500 }));
    });
});
