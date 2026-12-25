/**
 * Tests for sync-accept.js — what happens to this device's rows while the first
 * upload is in flight: a change made by any tab, and storage too full for the
 * repaired ids. The import carries the sections as they were when it was sent, and
 * mergeSection never uploads a local-only row, so accept() compares storage with
 * what it sent once the account is bound.
 */

import { beforeEach, describe, test, expect, vi } from 'vitest';
import { loadScripts } from './helpers/load.js';
import {
    installSyncLifecycle, serverTrip, drainFlushPump, seedSync,
    OUTBOX_KEY, createAccountRoutes,
} from './helpers/sync-harness.js';
import { jsonResponse } from './helpers/fetch-stub.js';
import { quotaError } from './helpers/storage-faults.js';

installSyncLifecycle();
beforeEach(() => { loadScripts('sync-helpers'); });

const ACCOUNT = '/wander/api/rugged-pine-42';
const stored = (key) => JSON.parse(localStorage.getItem(key));
const store = (key, rows) => localStorage.setItem(key, JSON.stringify(rows));

// Start accept() and stop it at the import request.
async function acceptUntilImport(sections) {
    seedSync({
        stored: Object.fromEntries(Object.entries(sections).map(([key, rows]) => [key, JSON.stringify(rows)])),
        routes: createAccountRoutes(),
    });
    const answer = global.fetch;
    let respond;
    let sent;
    global.fetch = vi.fn((url, opts) => {
        if (url.endsWith('/import')) {
            sent = JSON.parse(opts.body);
            return new Promise((resolve) => { respond = (status) => resolve(jsonResponse({}, { status })); });
        }
        return url.startsWith(ACCOUNT) ? Promise.resolve(jsonResponse({}, { status: 204 })) : answer(url, opts);
    });
    const accepting = window.WanderSync.accept();
    await vi.waitFor(() => expect(respond).toBeDefined());
    return { accepting, respond, sent };
}

// The requests about single rows, as [method, section/id, body].
const rowRequests = () => global.fetch.mock.calls
    .filter(([url]) => url.startsWith(ACCOUNT + '/') && !url.endsWith('/import'))
    .map(([url, o]) => [o.method, url.slice(ACCOUNT.length + 1), o.body && JSON.parse(o.body)]);

async function finish({ accepting, respond }) {
    respond(204);
    const result = await accepting;
    await drainFlushPump();
    expect(window.WanderSync.getState().outboxLength).toBe(0);
    return result;
}

describe('changes made while the upload is in flight', () => {
    const old = serverTrip({ id: 'old' });
    const added = serverTrip({ id: 'new' });

    test('are sent once the account is bound', async () => {
        const upload = await acceptUntilImport({ walk_visits: [old] });
        globalThis.syncedPut('walk_visits', [old, added], 'visits', 'new', added);
        globalThis.syncedDelete('walk_visits', [added], 'visits', 'old');
        await drainFlushPump();
        expect(rowRequests()).toEqual([]);

        await finish(upload);
        expect(rowRequests()).toEqual([['PUT', 'visits/new', added], ['DELETE', 'visits/old', undefined]]);
    });

    // Only storage tells: a tab that was closed since, or has not heard of the account.
    test('by another tab are sent too', async () => {
        const place = { id: 'loc', label: 'home', value: 'Home St 1' };
        const upload = await acceptUntilImport({ walk_visits: [old], walk_saved_locations: [place] });
        store('walk_visits', [added]);
        store('walk_saved_locations', [{ ...place, label: 'cabin' }]);
        await finish(upload);
        expect(rowRequests()).toEqual([
            ['PUT', 'visits/new', added],
            ['DELETE', 'visits/old', undefined],
            ['PUT', 'saved-locations/loc', { ...place, label: 'cabin' }],
        ]);
    });

    test('none: nothing more is sent', async () => {
        await finish(await acceptUntilImport({ walk_visits: [old, { ...old, id: 5 }] }));
        expect(rowRequests()).toEqual([]);
    });

    // storage.js frees space by dropping old geometry; the cloud keeps it.
    test('do not include geometry trimmed to make room', async () => {
        const drawn = { ...old, routeCoords: [[62, 25], [62.01, 25.01]], returnRouteCoords: [[62.01, 25.01], [62, 25]] };
        const upload = await acceptUntilImport({ walk_visits: [drawn] });
        store('walk_visits', [{ ...drawn, routeCoords: null, returnRouteCoords: null }]);
        await finish(upload);
        expect(rowRequests()).toEqual([]);
    });

    // The app stores [] when the last row goes; a missing key is the browser's
    // storage having been cleared, which must not empty the backup.
    test.each([[null], ['{broken']])('a section that is %s in storage by then deletes nothing', async (raw) => {
        const upload = await acceptUntilImport({ walk_visits: [old] });
        if (raw === null) localStorage.removeItem('walk_visits'); else localStorage.setItem('walk_visits', raw);
        await finish(upload);
        expect(rowRequests()).toEqual([]);
        expect(localStorage.getItem('walk_visits')).toBe(raw);
    });

    test('to a row whose id was repaired name the row the cloud holds', async () => {
        const home = { label: 'home', value: 'Home St 1' };
        const work = { label: 'work', value: 'Work St 2' };
        const upload = await acceptUntilImport({ walk_saved_locations: [home, work] });
        const [homeId, workId] = upload.sent.savedLocations.map((row) => row.id);
        globalThis.syncedDelete('walk_saved_locations', [work], 'savedLocations', home.value);
        await finish(upload);
        expect(rowRequests()).toEqual([['DELETE', 'saved-locations/' + homeId, undefined]]);
        expect(stored('walk_saved_locations')).toEqual([{ ...work, id: workId }]);
    });

    test('are dropped when the import fails, so no later account receives them', async () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        const { accepting, respond } = await acceptUntilImport({ walk_visits: [old] });
        globalThis.syncedDelete('walk_visits', [], 'visits', 'old');
        respond(500);
        await expect(accepting).rejects.toThrow();
        globalThis.syncedPut('walk_visits', [added], 'visits', 'new', added);
        await drainFlushPump();
        expect(rowRequests()).toEqual([]);
        expect(localStorage.getItem(OUTBOX_KEY)).toBeNull();
    });

    test('are still sent when the address bar cannot be updated', async () => {
        const { accepting, respond } = await acceptUntilImport({ walk_visits: [old] });
        globalThis.syncedDelete('walk_visits', [], 'visits', 'old');
        vi.spyOn(history, 'replaceState').mockImplementation(() => { throw new Error('SecurityError'); });
        respond(204);
        await expect(accepting).rejects.toThrow('SecurityError');
        await drainFlushPump();
        expect(rowRequests()).toEqual([['DELETE', 'visits/old', undefined]]);
    });
});

describe('with localStorage full', () => {
    // More walks than keep their geometry when space runs out, one of them with an id to repair.
    const route = Array.from({ length: 100 }, (_, i) => [62 + i / 1000, 25]);
    const walks = Array.from({ length: 60 }, (_, i) => serverTrip({
        id: i === 3 ? 1714500000000 : `v${i}`,
        date: new Date(Date.UTC(2026, 0, i + 1)).toISOString(),
        routeCoords: route,
    }));
    const withRoute = (rows) => rows.filter((row) => row.routeCoords).length;

    // Nothing may grow more than `room` characters past what is stored when this is called.
    function fillStorage(room = 0) {
        const real = Storage.prototype.setItem;
        const size = () => Object.keys(localStorage)
            .reduce((sum, key) => sum + key.length + localStorage.getItem(key).length, 0);
        const quota = size() + room;
        vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (key, value) {
            const old = localStorage.getItem(key);
            const grown = value.length - (old === null ? -key.length : old.length);
            if (size() + grown > quota) throw quotaError();
            return real.call(this, key, value);
        });
    }

    test('a failed import has trimmed no route', async () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        seedSync({
            stored: { walk_visits: JSON.stringify(walks) },
            routes: createAccountRoutes({ importReply: { status: 500 } }),
        });
        fillStorage();
        await expect(window.WanderSync.accept()).rejects.toThrow('POST /import failed: 500');
        expect(stored('walk_visits')).toEqual(walks);
    });

    test('a successful one makes room by trimming old routes the cloud now holds', async () => {
        const upload = await acceptUntilImport({ walk_visits: walks });
        fillStorage();
        await expect(finish(upload)).resolves.toEqual({ skipped: 0 });
        expect(withRoute(upload.sent.visits)).toBe(60);
        expect(window.WanderSync.getState()).toMatchObject({ state: 'accepted', username: 'rugged-pine-42' });
        expect(stored('walk_cloud_backup')).toMatchObject({ username: 'rugged-pine-42', token: 'tok-rp42' });
        expect(stored('walk_visits').map((v) => v.id)).toEqual(upload.sent.visits.map((v) => v.id));
        expect(withRoute(stored('walk_visits'))).toBe(50);
        expect(rowRequests()).toEqual([]);
    });

    // storage.js may trim a row before the outbox sends it.
    test('a walk added during the upload is sent with its route', async () => {
        const upload = await acceptUntilImport({ walk_visits: walks });
        const late = serverTrip({ id: 'late', date: '2025-01-01T00:00:00Z', routeCoords: route });
        store('walk_visits', [...walks, late]);
        fillStorage();
        await finish(upload);
        expect(stored('walk_visits').find((v) => v.id === 'late').routeCoords).toBeNull();
        expect(rowRequests()).toEqual([['PUT', 'visits/late', late]]);
    });

    // A bound device whose rows have no ids would lose them in the next load's merge.
    test.each([
        ['nothing', 0],
        ['the account record but not the repaired ids', 200],
        ['the repaired ids but not the account record', 460],
    ])('with no route to trim and room for %s, the upload is given up and nothing here changes', async (_, room) => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        const places = Array.from({ length: 10 }, (_, i) => ({ label: 'x', value: `St ${i}` }));
        const few = walks.slice(0, 5);
        const { accepting, respond } = await acceptUntilImport({ walk_visits: few, walk_saved_locations: places });
        fillStorage(room);
        respond(204);
        await expect(accepting).rejects.toThrow(/storage is full/i);
        expect(stored('walk_visits')).toEqual(few);
        expect(stored('walk_saved_locations')).toEqual(places);
        expect(localStorage.getItem('walk_cloud_backup')).toBeNull();
        expect(window.WanderSync.getState()).toMatchObject({ state: 'anonymous', token: null });
        expect(global.fetch.mock.calls.at(-1)).toMatchObject([ACCOUNT, { method: 'DELETE' }]);
    });
});
