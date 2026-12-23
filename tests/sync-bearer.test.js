/**
 * Tests for the credential on the wire: which token each cloud-backup request
 * carries. The API answers 401 without it, and mockFetch enforces that it is
 * there; this file pins that it is the right one. accept()'s import is covered
 * with the rest of the upload in sync-accept.test.js.
 */

import { describe, test, expect, vi } from 'vitest';
import {
    installSyncLifecycle, loadSync, setLocation, setLocalStorage, mockFetch, bearerOf,
    setupAccepted, drainFlushPump, serverTrip,
} from './helpers/sync-harness.js';
installSyncLifecycle();

const EMPTY_ACCOUNT = { visits: [], favorites: [], savedLocations: [], history: [] };
const ownRecord = () => JSON.stringify({ state: 'accepted', username: 'rugged-pine-42', token: 'tok-rp42' });

// Every request made, as [method, url, Authorization].
const sent = () => global.fetch.mock.calls.map(([url, init]) => [init.method, url, bearerOf(init)]);

describe('the Bearer token each request carries', () => {
    test('reloading a bound account downloads it with the stored token', async () => {
        setLocation('/wander/rugged-pine-42');
        setLocalStorage({ walk_cloud_backup: ownRecord() });
        mockFetch({ '/wander/api/rugged-pine-42': EMPTY_ACCOUNT });
        loadSync();
        await window.WanderSync.init();
        expect(sent()).toEqual([['GET', '/wander/api/rugged-pine-42', 'Bearer tok-rp42']]);
    });

    test('opening a private link on a fresh device downloads with the token from the link', async () => {
        setLocation('/wander/rugged-pine-42', '#t=tok-link');
        setLocalStorage({});
        vi.spyOn(window, 'confirm').mockReturnValue(true);
        mockFetch({ '/wander/api/rugged-pine-42': EMPTY_ACCOUNT });
        loadSync();
        await window.WanderSync.init();
        expect(sent()).toEqual([['GET', '/wander/api/rugged-pine-42', 'Bearer tok-link']]);
    });

    test('switching to another account downloads with its token, not the stored one', async () => {
        setLocation('/wander/mossy-fern-7', '#t=tok-mf7');
        setLocalStorage({ walk_cloud_backup: ownRecord() });
        vi.spyOn(window, 'confirm').mockReturnValue(true);
        mockFetch({ '/wander/api/mossy-fern-7': EMPTY_ACCOUNT });
        loadSync();
        await window.WanderSync.init();
        expect(sent()).toEqual([['GET', '/wander/api/mossy-fern-7', 'Bearer tok-mf7']]);
    });

    test('queued puts and deletes are sent with the account token', async () => {
        await setupAccepted('rugged-pine-42');
        mockFetch({
            'PUT /wander/api/rugged-pine-42/visits/v1': { status: 204 },
            'DELETE /wander/api/rugged-pine-42/visits/v2': { status: 204 },
        });
        window.WanderSync.mutate('visits', 'put', 'v1', serverTrip({ id: 'v1' }));
        window.WanderSync.mutate('visits', 'delete', 'v2');
        await drainFlushPump();
        expect(sent()).toEqual([
            ['PUT', '/wander/api/rugged-pine-42/visits/v1', 'Bearer tok-rugged-pine-42'],
            ['DELETE', '/wander/api/rugged-pine-42/visits/v2', 'Bearer tok-rugged-pine-42'],
        ]);
    });

    test('deleting the account is sent with its token', async () => {
        await setupAccepted('rugged-pine-42');
        mockFetch({ 'DELETE /wander/api/rugged-pine-42': { status: 204 } });
        await window.WanderSync.deleteAccount();
        expect(sent()).toEqual([['DELETE', '/wander/api/rugged-pine-42', 'Bearer tok-rugged-pine-42']]);
    });
});
