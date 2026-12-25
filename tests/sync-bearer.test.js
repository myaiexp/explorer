/**
 * Tests for the credential on the wire: which token each cloud-backup request
 * carries. The API answers 401 without it, and mockFetch enforces that it is
 * there; this file pins that it is the right one. accept()'s import is covered
 * with the rest of the upload in sync-accept.test.js.
 */

import { describe, test, expect, vi } from 'vitest';
import {
    installSyncLifecycle, mockFetch, setupAccepted, drainFlushPump, serverTrip,
    initSync, accountBody, boundPage, switchPage, sentRequests,
} from './helpers/sync-harness.js';

installSyncLifecycle();

describe('the Bearer token each request carries', () => {
    test('reloading a bound account downloads it with the stored token', async () => {
        await initSync(boundPage());
        expect(sentRequests()).toMatchObject([
            { method: 'GET', path: '/wander/api/rugged-pine-42', bearer: 'Bearer tok-rp42' },
        ]);
    });

    test('opening a private link on a fresh device downloads with the token from the link', async () => {
        vi.spyOn(window, 'confirm').mockReturnValue(true);
        await initSync({
            path: '/wander/rugged-pine-42',
            hash: '#t=tok-link',
            routes: { '/wander/api/rugged-pine-42': accountBody() },
        });
        expect(sentRequests()).toMatchObject([
            { method: 'GET', path: '/wander/api/rugged-pine-42', bearer: 'Bearer tok-link' },
        ]);
    });

    test('switching to another account downloads with its token, not the stored one', async () => {
        vi.spyOn(window, 'confirm').mockReturnValue(true);
        await initSync(switchPage());
        expect(sentRequests()).toMatchObject([
            { method: 'GET', path: '/wander/api/mossy-fern-7', bearer: 'Bearer tok-mf7' },
        ]);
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
        expect(sentRequests()).toMatchObject([
            { method: 'PUT', path: '/wander/api/rugged-pine-42/visits/v1', bearer: 'Bearer tok-rugged-pine-42' },
            { method: 'DELETE', path: '/wander/api/rugged-pine-42/visits/v2', bearer: 'Bearer tok-rugged-pine-42' },
        ]);
    });

    test('deleting the account is sent with its token', async () => {
        await setupAccepted('rugged-pine-42');
        mockFetch({ 'DELETE /wander/api/rugged-pine-42': { status: 204 } });
        await window.WanderSync.deleteAccount();
        expect(sentRequests()).toMatchObject([
            { method: 'DELETE', path: '/wander/api/rugged-pine-42', bearer: 'Bearer tok-rugged-pine-42' },
        ]);
    });
});
