/**
 * Tests for sync-accept.js — WanderSync.accept(), which creates the cloud-backup
 * account and uploads what this device already holds. Driven through the real
 * sync.js, so the auth triple and apiFetch are the production ones.
 */

import { describe, test, expect, vi } from 'vitest';
import {
    installSyncLifecycle, loadSync, setLocation, setLocalStorage, mockFetch, serverTrip, drainFlushPump,
} from './helpers/sync-harness.js';
import { jsonResponse } from './helpers/fetch-stub.js';
installSyncLifecycle();

describe('WanderSync.accept', () => {
    test('generates UUID for legacy saved_locations missing id', async () => {
        setLocation('/wander/');
        setLocalStorage({ walk_saved_locations: JSON.stringify([{ label: 'home', value: 'Home St 1' }]) });
        mockFetch({
            'POST /wander/api/accounts': { username: 'rugged-pine-42', token: 'tok-rp42' },
            'POST /wander/api/rugged-pine-42/import': { status: 204 },
        });
        loadSync();
        await window.WanderSync.accept();
        const stored = JSON.parse(localStorage.getItem('walk_saved_locations'));
        expect(stored[0]).toHaveProperty('id');
        expect(stored[0].id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    });

    test('rewrites URL and fires state-change event on success', async () => {
        setLocation('/wander/');
        setLocalStorage({});
        mockFetch({
            'POST /wander/api/accounts': { username: 'rugged-pine-42', token: 'tok-rp42' },
            'POST /wander/api/rugged-pine-42/import': { status: 204 },
        });
        const replaceSpy = vi.spyOn(history, 'replaceState');
        const eventSpy = vi.fn();
        window.addEventListener('wander-sync-state-change', eventSpy);
        loadSync();
        await window.WanderSync.accept();
        // The secret token rides in the URL fragment so the link itself is the credential.
        expect(replaceSpy).toHaveBeenCalledWith(null, '', '/wander/rugged-pine-42#t=tok-rp42');
        expect(window.WanderSync.getState()).toMatchObject({ state: 'accepted', username: 'rugged-pine-42', token: 'tok-rp42' });
        expect(window.WanderSync.getState().link).toBe('https://mase.fi/wander/rugged-pine-42#t=tok-rp42');
        expect(eventSpy).toHaveBeenCalled();
        window.removeEventListener('wander-sync-state-change', eventSpy);
    });

    test('does not write flag if import POST fails', async () => {
        setLocation('/wander/');
        setLocalStorage({});
        mockFetch({
            'POST /wander/api/accounts': { username: 'rugged-pine-42', token: 'tok-rp42' },
            'POST /wander/api/rugged-pine-42/import': { status: 500 },
        });
        loadSync();
        await expect(window.WanderSync.accept()).rejects.toThrow();
        expect(localStorage.getItem('walk_cloud_backup')).toBeNull();
        expect(window.WanderSync.getState().state).toBe('anonymous');
    });

    // The server hands the token out once, so an account whose first upload
    // failed is unreachable the moment the client drops it.
    const DELETE_URL = '/wander/api/rugged-pine-42';
    const deletes = () => global.fetch.mock.calls.filter(([, o]) => o.method === 'DELETE');

    test.each([[413], [500], ['OFFLINE']])('import failing with %s deletes the new account', async (failure) => {
        setLocation('/wander/');
        setLocalStorage({});
        mockFetch({
            'POST /wander/api/accounts': { username: 'rugged-pine-42', token: 'tok-rp42' },
            'POST /wander/api/rugged-pine-42/import': failure === 'OFFLINE' ? failure : { status: failure },
            ['DELETE ' + DELETE_URL]: { status: 204 },
        });
        loadSync();
        const err = await window.WanderSync.accept().catch((e) => e);
        expect(err).toBeInstanceOf(Error);
        expect(err.status).toBe(failure === 'OFFLINE' ? undefined : failure);
        expect(deletes()).toHaveLength(1);
        expect(deletes()[0][0]).toBe(DELETE_URL);
        expect(deletes()[0][1].headers.Authorization).toBe('Bearer tok-rp42');
        expect(window.WanderSync.getState()).toMatchObject({ state: 'anonymous', token: null });
    });

    test.each([['OFFLINE'], [{ status: 500 }]])('a failed cleanup (%o) still reports the import error', async (cleanup) => {
        setLocation('/wander/');
        setLocalStorage({});
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        mockFetch({
            'POST /wander/api/accounts': { username: 'rugged-pine-42', token: 'tok-rp42' },
            'POST /wander/api/rugged-pine-42/import': { status: 413 },
            ['DELETE ' + DELETE_URL]: cleanup,
        });
        loadSync();
        await expect(window.WanderSync.accept()).rejects.toThrow('POST /import failed: 413');
        await vi.waitFor(() => expect(warn).toHaveBeenCalledTimes(1));
    });

    test('a failed account creation has nothing to delete', async () => {
        setLocation('/wander/');
        setLocalStorage({});
        mockFetch({ 'POST /wander/api/accounts': { status: 429 } });
        loadSync();
        await expect(window.WanderSync.accept()).rejects.toThrow();
        expect(deletes()).toHaveLength(0);
    });

    test('an error after the account is recorded does not delete it or drop its token', async () => {
        setLocation('/wander/');
        setLocalStorage({});
        mockFetch({
            'POST /wander/api/accounts': { username: 'rugged-pine-42', token: 'tok-rp42' },
            'POST /wander/api/rugged-pine-42/import': { status: 204 },
        });
        loadSync();
        vi.spyOn(history, 'replaceState').mockImplementation(() => { throw new Error('SecurityError'); });
        await expect(window.WanderSync.accept()).rejects.toThrow('SecurityError');
        expect(deletes()).toHaveLength(0);
        expect(window.WanderSync.getState()).toMatchObject({ state: 'accepted', token: 'tok-rp42' });
    });

    test('the upload outlives the default request timeout', async () => {
        // 5 MiB on a slow mobile uplink takes longer than FETCH_TIMEOUT_MS.
        setLocation('/wander/');
        setLocalStorage({});
        const timed = vi.spyOn(globalThis, 'fetchWithTimeout');
        mockFetch({
            'POST /wander/api/accounts': { username: 'rugged-pine-42', token: 'tok-rp42' },
            'POST /wander/api/rugged-pine-42/import': { status: 204 },
        });
        loadSync();
        await window.WanderSync.accept();
        const ms = (part) => timed.mock.calls.find(([url]) => url.endsWith(part))[2];
        expect(ms('/import')).toBeGreaterThan(globalThis.FETCH_TIMEOUT_MS);
        expect(ms('/accounts')).toBeUndefined();
    });

    // The first upload is the only one that carries the walks recorded before the
    // account existed: later syncs push queued mutations, never rows the server
    // is missing. A section dropped here is lost from the backup with no error.
    test('uploads every local row of all four sections, authenticated with the new token', async () => {
        const visit = serverTrip({ id: 'visit-1', destName: 'Museum', poiCategory: 'culture' });
        const favorite = { id: 'fav-1', destLat: 62.3, destLng: 25.3, destName: 'Lake' };
        const trip = serverTrip({ id: 'hist-1', destName: 'Forest' });
        const withId = { id: 'loc-1', label: 'work', value: 'Work St 2' };
        const legacy = { label: 'home', value: 'Home St 1' };
        setLocation('/wander/');
        setLocalStorage({
            walk_visits: JSON.stringify([visit]),
            walk_favorites: JSON.stringify([favorite]),
            walk_saved_locations: JSON.stringify([withId, legacy]),
            walk_history: JSON.stringify([trip]),
        });
        mockFetch({
            'POST /wander/api/accounts': { username: 'rugged-pine-42', token: 'tok-rp42' },
            'POST /wander/api/rugged-pine-42/import': { status: 204 },
        });
        loadSync();
        await window.WanderSync.accept();

        const imports = global.fetch.mock.calls.filter(([url]) => url.endsWith('/import'));
        expect(imports).toHaveLength(1);
        const [, init] = imports[0];
        expect(new Headers(init.headers).get('Authorization')).toBe('Bearer tok-rp42');

        // The id minted for the legacy row must be the one kept locally, or a later
        // edit or delete would address a cloud row that does not exist.
        const mintedId = JSON.parse(localStorage.getItem('walk_saved_locations'))[1].id;
        expect(mintedId).toEqual(expect.any(String));
        expect(JSON.parse(init.body)).toMatchObject({
            visits: [visit],
            favorites: [favorite],
            savedLocations: [withId, { ...legacy, id: mintedId }],
            history: [trip],
        });
    });

    // One row the server refuses would fail the import, and every later attempt too.
    test('a numeric-id visit is repaired and an unusable one left out, so the good rows upload', async () => {
        const good = serverTrip({ id: 'visit-1' });
        const numeric = serverTrip({ id: 1714500000000 });
        const unusable = serverTrip({ id: 'visit-3', destLat: null });
        setLocation('/wander/');
        setLocalStorage({ walk_visits: JSON.stringify([good, numeric, unusable]) });
        mockFetch({
            'POST /wander/api/accounts': { username: 'rugged-pine-42', token: 'tok-rp42' },
            'POST /wander/api/rugged-pine-42/import': { status: 204 },
        });
        loadSync();
        await expect(window.WanderSync.accept()).resolves.toEqual({ skipped: 1 });

        const [, init] = global.fetch.mock.calls.find(([url]) => url.endsWith('/import'));
        expect(JSON.parse(init.body).visits.map((v) => v.id)).toEqual(['visit-1', '1714500000000']);
        expect(JSON.parse(localStorage.getItem('walk_visits')))
            .toEqual([good, { ...numeric, id: '1714500000000' }, unusable]);
    });

    test('fails, rather than upload ids this device does not hold, when they cannot be stored', async () => {
        setLocation('/wander/');
        setLocalStorage({ walk_visits: JSON.stringify([serverTrip({ id: 5 })]) });
        mockFetch({ 'POST /wander/api/accounts': { username: 'rugged-pine-42', token: 'tok-rp42' } });
        loadSync();
        const write = vi.spyOn(globalThis, 'writeStoredArray').mockReturnValue(false);
        await expect(window.WanderSync.accept()).rejects.toThrow(/repaired/);
        write.mockRestore();
        expect(global.fetch.mock.calls.some(([url]) => url.endsWith('/import'))).toBe(false);
        expect(window.WanderSync.getState().state).toBe('anonymous');
    });
});

// The import carries the sections as they were when it was sent. mergeSection never
// uploads a local-only row, so a change made during the upload has to be queued.
describe('changes made while the upload is in flight', () => {
    // Start accept() and stop it at the import request.
    async function acceptUntilImport() {
        setLocation('/wander/');
        setLocalStorage({ walk_visits: JSON.stringify([serverTrip({ id: 'old' })]) });
        mockFetch({
            'POST /wander/api/accounts': { username: 'rugged-pine-42', token: 'tok-rp42' },
            'PUT /wander/api/rugged-pine-42/visits/new': { status: 204 },
            'DELETE /wander/api/rugged-pine-42/visits/old': { status: 204 },
            'DELETE /wander/api/rugged-pine-42': { status: 204 },
        });
        const answer = global.fetch;
        let respond;
        global.fetch = vi.fn((url, opts) => (url.endsWith('/import')
            ? new Promise((resolve) => { respond = (status) => resolve(jsonResponse({}, { status })); })
            : answer(url, opts)));
        loadSync();
        const accepting = window.WanderSync.accept();
        await vi.waitFor(() => expect(respond).toBeDefined());
        return { accepting, respond };
    }
    const rowRequests = () => global.fetch.mock.calls
        .filter(([url]) => url.includes('/visits/'))
        .map(([url, o]) => [o.method, url.split('/').pop(), o.body && JSON.parse(o.body)]);

    test('are sent, in order, once the account is bound', async () => {
        const { accepting, respond } = await acceptUntilImport();
        const row = serverTrip({ id: 'new' });
        window.WanderSync.mutate('visits', 'put', 'new', row);
        window.WanderSync.mutate('visits', 'delete', 'old');
        await drainFlushPump();
        expect(rowRequests()).toEqual([]);

        respond(204);
        await accepting;
        await drainFlushPump();
        expect(rowRequests()).toEqual([['PUT', 'new', row], ['DELETE', 'old', undefined]]);
        expect(window.WanderSync.getState().outboxLength).toBe(0);
    });

    test('are dropped when the import fails, so no later account receives them', async () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        const { accepting, respond } = await acceptUntilImport();
        window.WanderSync.mutate('visits', 'delete', 'old');
        respond(500);
        await expect(accepting).rejects.toThrow();
        window.WanderSync.mutate('visits', 'put', 'new', serverTrip({ id: 'new' }));
        await drainFlushPump();
        expect(rowRequests()).toEqual([]);
        expect(localStorage.getItem('walk_sync_outbox')).toBeNull();
    });

    test('are still sent when the address bar cannot be updated', async () => {
        const { accepting, respond } = await acceptUntilImport();
        window.WanderSync.mutate('visits', 'delete', 'old');
        vi.spyOn(history, 'replaceState').mockImplementation(() => { throw new Error('SecurityError'); });
        respond(204);
        await expect(accepting).rejects.toThrow('SecurityError');
        await drainFlushPump();
        expect(rowRequests()).toEqual([['DELETE', 'old', undefined]]);
    });
});
