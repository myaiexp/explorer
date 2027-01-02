/**
 * Tests for what happens to rows saved while a link's account is still downloading
 * onto an empty device (init Case 3). The page is usable for the whole download.
 */

import { describe, test, expect, vi } from 'vitest';
import {
    installSyncLifecycle, seedSync, drainFlushPump, serverTrip, accountBody, switchPage,
    parkRequest, storedSection, sentRequests, outbox, OTHER_ACCOUNT,
} from './helpers/sync-harness.js';
import { failSetItem } from './helpers/storage-faults.js';
import { installToastStubs } from './helpers/toast-stubs.js';
import { loadScripts } from './helpers/load.js';
import { CONSENT_KEY, CREATED_RECORD_JSON, otherTabStores } from './helpers/sync-tabs-suite.js';

installSyncLifecycle();
loadScripts('sync-helpers');

const ids = (key) => storedSection(key).map((row) => row.id);
const writes = () => sentRequests().filter((r) => r.method !== 'GET')
    .map(({ method, path }) => `${method} ${path.replace('/wander/api/mossy-fern-7/', '')}`);

// Opens the link on an empty device and stops with its GET unanswered. finish(reply)
// answers it and waits for init() and the pump.
function openLink({ stored = {} } = {}) {
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    seedSync({ ...switchPage(), stored, routes: undefined });
    const { release } = parkRequest({ method: 'GET', path: '/wander/api/' + OTHER_ACCOUNT.username });
    const settled = window.WanderSync.init();
    return async (reply) => {
        release(reply);
        await settled;
        await drainFlushPump();
    };
}

const save = (key, section, row) =>
    globalThis.syncedPut(key, [row, ...storedSection(key)], section, row.id, row);
const mine = serverTrip({ id: 'mine', date: '2026-05-02T10:00:00.000Z' });
const theirs = serverTrip({ id: 'theirs', date: '2026-05-01T10:00:00.000Z' });

describe('a row saved while the link is loading', () => {
    test('a walk stays on the device and is uploaded to the account', async () => {
        const finish = openLink();
        save('walk_history', 'history', mine);
        await finish(accountBody({ history: [theirs] }));

        expect(window.WanderSync.getState()).toMatchObject({ state: 'accepted', ...OTHER_ACCOUNT });
        expect(ids('walk_history')).toEqual(['mine', 'theirs']);
        expect(sentRequests({ method: 'PUT' })).toEqual([{
            method: 'PUT', path: '/wander/api/mossy-fern-7/history/mine',
            bearer: 'Bearer tok-mf7', body: mine,
        }]);
    });

    test('every section is kept and uploaded, whichever tab saved it', async () => {
        const finish = openLink();
        save('walk_visits', 'visits', mine);
        // Another tab's write: this one only sees it in storage.
        localStorage.setItem('walk_favorites', JSON.stringify([{ id: 'fav', destName: 'Park' }]));
        localStorage.setItem('walk_saved_locations', JSON.stringify([{ id: 'home', label: 'Home', value: '1' }]));
        await finish(accountBody({ visits: [theirs] }));

        expect(ids('walk_visits').sort()).toEqual(['mine', 'theirs']);
        expect(ids('walk_favorites')).toEqual(['fav']);
        expect(ids('walk_saved_locations')).toEqual(['home']);
        expect(writes()).toEqual(['PUT visits/mine', 'PUT favorites/fav', 'PUT saved-locations/home']);
    });

    test('saved and removed again, it is neither stored nor sent', async () => {
        const finish = openLink();
        save('walk_visits', 'visits', mine);
        globalThis.syncedDelete('walk_visits', [], 'visits', 'mine');
        await finish(accountBody({ visits: [theirs] }));
        expect(ids('walk_visits')).toEqual(['theirs']);
        expect(writes()).toEqual([]);
    });

    test('an imported row the account already has does not overwrite it', async () => {
        const finish = openLink();
        save('walk_visits', 'visits', { ...theirs, destName: 'from an old backup file' });
        await finish(accountBody({
            visits: [{ ...theirs, destName: 'Park', updatedAt: '2026-05-01T10:00:00.000Z' }],
        }));
        expect(storedSection('walk_visits').map((v) => v.destName)).toEqual(['Park']);
        expect(writes()).toEqual([]);
    });

    test('a walk whose id the account uses in another section is still uploaded', async () => {
        const finish = openLink();
        save('walk_history', 'history', mine);
        await finish(accountBody({ visits: [{ ...theirs, id: mine.id }] }));
        expect(ids('walk_history')).toEqual(['mine']);
        expect(writes()).toEqual(['PUT history/mine']);
    });

    test.each([
        ['the download fails', (finish) => finish({ status: 500 })],
        ['the account cannot be bound', (finish) => {
            failSetItem((key) => key === CONSENT_KEY);
            return finish(accountBody({ history: [theirs] }));
        }],
    ])('it stays on the unbound device, unsent, when %s', async (_name, settle) => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        installToastStubs();
        const finish = openLink();
        save('walk_history', 'history', mine);
        await settle(finish);
        expect(window.WanderSync.getState().state).toBe('anonymous');
        expect(ids('walk_history')).toEqual(['mine']);
        expect(outbox()).toEqual([]);
        expect(writes()).toEqual([]);
    });

    test('it goes to the account another tab created meanwhile, once', async () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        installToastStubs();
        const finish = openLink();
        save('walk_history', 'history', mine);
        otherTabStores(CREATED_RECORD_JSON);
        await finish(accountBody({ history: [theirs] }));
        expect(ids('walk_history')).toEqual(['mine']);
        expect(sentRequests({ method: 'PUT' }).map((r) => r.path))
            .toEqual(['/wander/api/rugged-pine-42/history/mine']);
    });
});

describe('another tab loaded the same link first', () => {
    const LINKED_RECORD_JSON = JSON.stringify({ state: 'accepted', ...OTHER_ACCOUNT });

    test('only changes made here are sent, not the rows that tab downloaded', async () => {
        const finish = openLink();
        localStorage.setItem('walk_visits', JSON.stringify([theirs, serverTrip({ id: 'gone-since' })]));
        otherTabStores(LINKED_RECORD_JSON);
        save('walk_visits', 'visits', mine);
        await finish(accountBody({ visits: [theirs] }));
        expect(ids('walk_visits')).toContain('mine');
        expect(writes()).toEqual(['PUT visits/mine']);
    });

    test('a row deleted here is not brought back by the older download', async () => {
        const finish = openLink();
        localStorage.setItem('walk_visits', JSON.stringify([theirs]));
        otherTabStores(LINKED_RECORD_JSON);
        globalThis.syncedDelete('walk_visits', [], 'visits', 'theirs');
        await finish(accountBody({ visits: [theirs] }));
        expect(ids('walk_visits')).toEqual([]);
        expect(writes()).toEqual(['DELETE visits/theirs']);
    });

    test('a change that tab still has queued is not undone', async () => {
        const finish = openLink();
        otherTabStores(LINKED_RECORD_JSON);
        localStorage.setItem('walk_sync_outbox', JSON.stringify([
            { queueId: 'q1', section: 'visits', op: 'delete', id: 'theirs' }]));
        await finish(accountBody({ visits: [theirs] }));
        expect(ids('walk_visits')).toEqual([]);
        expect(writes()).toEqual(['DELETE visits/theirs']);
    });
});
