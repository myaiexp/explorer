/**
 * Tests for sync-consent.js when another tab changes the consent record while
 * this one has a request or a prompt in flight: accept, deleteAccount, a link
 * load, init() and a queued change.
 */

import { describe, test, expect, vi } from 'vitest';
import {
    installSyncLifecycle, initSync, setupAccepted, okFetch, parkRequest, createAccountRoutes,
    drainFlushPump, acceptedRecord, accountBody, serverTrip, OUTBOX_KEY, sentRequests, sentRoutes,
    boundPage, linkPage, storedSection, consentRecord,
} from './helpers/sync-harness.js';
import {
    CONSENT_KEY, ACCOUNT_RECORD, CREATED_RECORD_JSON, state, otherTabStores,
} from './helpers/sync-tabs-suite.js';

installSyncLifecycle();

const LAKE = { username: 'quiet-lake-7', token: 'tok-ql7' };

describe('two tabs racing', () => {
    test.each([204, 500])('the slower accept() yields to the stored account (import %i)', async (status) => {
        await initSync();
        const { started, release } = parkRequest({
            method: 'POST', path: '/wander/api/quiet-lake-7/import',
            routes: {
                ...createAccountRoutes({ username: 'quiet-lake-7', token: 'tok-ql7' }),
                '*': { status: 204 },
            },
        });
        const accepting = window.WanderSync.accept();
        await started;
        window.WanderSync.mutate('visits', 'delete', 'mid-import');
        otherTabStores(CREATED_RECORD_JSON);
        release({ status });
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
        const { started, release } = parkRequest({ method: 'DELETE' });
        const deleting = window.WanderSync.deleteAccount();
        await started;
        otherTabStores(JSON.stringify(ACCOUNT_RECORD));
        release();
        await deleting;
        expect(consentRecord()).toEqual(ACCOUNT_RECORD);
        expect(state()).toMatchObject(ACCOUNT_RECORD);
    });

    test.each([
        ['a different account', ACCOUNT_RECORD],
        ['a new token for the same account', { state: 'accepted', username: 'quiet-lake-7', token: 'tok-new' }],
    ])('deleteAccount() refused with 401 binds to %s stored by then', async (_, stored) => {
        await setupAccepted('quiet-lake-7');
        const { started, release } = parkRequest({ method: 'DELETE' });
        const deleting = window.WanderSync.deleteAccount();
        await started;
        otherTabStores(JSON.stringify(stored), { announce: false });
        release({ status: 401 });
        await expect(deleting).rejects.toThrow(/401/);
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
        await initSync(linkPage({ account: LAKE, stored: { walk_visits: visits } }));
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
    const { started, release } = parkRequest({ method: 'GET' });
    const loading = initSync({
        ...linkPage({ account: LAKE, stored: { [CONSENT_KEY]: JSON.stringify(ACCOUNT_RECORD) } }),
        routes: undefined,
    });
    await started;
    window.WanderSync.mutate('visits', 'delete', 'x');
    release({ status: 500 });
    await loading;
    await drainFlushPump();
    expect(sentRoutes()).toContain('DELETE /wander/api/rugged-pine-42/visits/x');
});

// Another tab switches the device to ACCOUNT (clearing the queue) while this one,
// bound to quiet-lake-7, is still downloading an account in init().
describe('switched by another tab during init()', () => {
    async function switchedDuringGet(page, reply) {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        vi.spyOn(window, 'confirm').mockReturnValue(true);
        const { started, release } = parkRequest({ method: 'GET' });
        const loading = initSync({
            ...page,
            stored: { [CONSENT_KEY]: acceptedRecord(LAKE.username, LAKE.token) },
            routes: undefined,
        });
        await started;
        window.WanderSync.mutate('visits', 'delete', 'before');
        otherTabStores(JSON.stringify(ACCOUNT_RECORD));
        localStorage.removeItem(OUTBOX_KEY);
        window.WanderSync.mutate('visits', 'delete', 'after');
        release(reply);
        await loading;
        await drainFlushPump();
        expect(state()).toMatchObject(ACCOUNT_RECORD);
        expect(sentRoutes().filter((r) => !r.startsWith('GET'))).toEqual([]);
    }

    test('its own account: neither its rows nor its changes reach the new one', async () => {
        await switchedDuringGet(boundPage({ account: LAKE }),
            accountBody({ visits: [serverTrip({ id: 'old-account' })] }));
        expect(storedSection('walk_visits')).toEqual([]);
    });

    test('a link that then fails to load: its changes do not reach the new account', async () => {
        await switchedDuringGet(linkPage({ account: { username: 'calm-hill-3', token: 'tok-ch3' } }), { status: 500 });
    });
});
