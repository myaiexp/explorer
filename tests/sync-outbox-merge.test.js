/**
 * Tests for the Case 2 merge against a durable outbox: a reload of a synced
 * account must not let the GET snapshot overrule a mutation still waiting to
 * reach the server, and every queued mutation must reach a real server route.
 *
 * Driven through WanderSync.init() so the order under test is the production one:
 * GET → merge → resume the pump.
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, test, expect, vi } from 'vitest';
import {
    installSyncLifecycle, serverTrip, drainFlushPump, seedSync, initSync, accountBody,
    ACCOUNT, boundPage, OUTBOX_KEY, outboxOf, sentRequests, sentRoutes, storedSection,
} from './helpers/sync-harness.js';
import { jsonResponse } from './helpers/fetch-stub.js';

installSyncLifecycle();

const ACCOUNT_URL = '/wander/api/' + ACCOUNT.username;

// One server row per synced section, in the shape GET /:username emits.
const SERVER_ROWS = {
    visits: serverTrip({ id: 'x', updatedAt: '2024-06-01T00:00:00Z' }),
    history: serverTrip({ id: 'x', updatedAt: '2024-06-01T00:00:00Z' }),
    favorites: { id: 'x', payload: { destLat: 62, destLng: 25 }, updatedAt: '2024-06-01T00:00:00Z' },
    savedLocations: { id: 'x', label: 'Home', value: '62,25', updatedAt: '2024-06-01T00:00:00Z' },
};
const LOCAL_KEYS = {
    visits: 'walk_visits',
    history: 'walk_history',
    favorites: 'walk_favorites',
    savedLocations: 'walk_saved_locations',
};
const ROUTES = {
    visits: 'visits',
    history: 'history',
    favorites: 'favorites',
    savedLocations: 'saved-locations',
};

// Reload a synced account with `outbox` (outboxOf's arguments) queued and `account`
// on the server.
async function reload({ outbox, account, local = {} }) {
    const page = boundPage({
        stored: { [OUTBOX_KEY]: outboxOf(...outbox), ...local },
        reply: accountBody(account),
    });
    Object.values(ROUTES).forEach((route) => {
        page.routes['DELETE ' + ACCOUNT_URL + '/' + route + '/x'] = {};
        page.routes['PUT ' + ACCOUNT_URL + '/' + route + '/x'] = {};
    });
    await initSync(page);
}

describe('Case 2 merge honours queued deletes', () => {
    test.each(Object.keys(SERVER_ROWS))('%s: a queued delete keeps the server row out of localStorage', async (section) => {
        await reload({
            outbox: [[section, 'delete', 'x']],
            account: { [section]: [SERVER_ROWS[section]] },
        });
        expect(storedSection(LOCAL_KEYS[section])).toEqual([]);

        await drainFlushPump();
        expect(storedSection(LOCAL_KEYS[section])).toEqual([]);
        expect(sentRoutes({ method: 'DELETE' })).toEqual(['DELETE ' + ACCOUNT_URL + '/' + ROUTES[section] + '/x']);
        expect(window.WanderSync._outbox.peek()).toEqual([]);
    });

    test('a delete queued after a put wins: the last op on an id decides', async () => {
        await reload({
            outbox: [
                ['visits', 'put', 'x', { id: 'x' }],
                ['visits', 'delete', 'x'],
            ],
            account: { visits: [SERVER_ROWS.visits] },
        });
        expect(storedSection('walk_visits')).toEqual([]);
    });

    test('a delete in another section leaves a same-id row alone', async () => {
        await reload({
            outbox: [['favorites', 'delete', 'x']],
            account: { visits: [SERVER_ROWS.visits] },
        });
        expect(storedSection('walk_visits').map(row => row.id)).toEqual(['x']);
    });

    test('rows with no queued mutation still merge in', async () => {
        await reload({
            outbox: [['visits', 'delete', 'other']],
            account: { visits: [SERVER_ROWS.visits] },
        });
        expect(storedSection('walk_visits').map(row => row.id)).toEqual(['x']);
    });
});

describe('Case 2 merge honours queued puts', () => {
    // App-written rows carry no updatedAt, so last-write-wins alone reads them as
    // epoch 0 and hands the row to the stale server copy.
    const localVisit = { id: 'x', destName: 'local edit' };

    test('a queued put keeps the local row over a newer-stamped server row', async () => {
        await reload({
            outbox: [['visits', 'put', 'x', localVisit]],
            account: { visits: [{ ...SERVER_ROWS.visits, destName: 'stale server' }] },
            local: { walk_visits: JSON.stringify([localVisit]) },
        });
        expect(storedSection('walk_visits')).toEqual([localVisit]);
    });

    test('a put queued after a delete wins: the row was re-added locally', async () => {
        await reload({
            outbox: [
                ['visits', 'delete', 'x'],
                ['visits', 'put', 'x', localVisit],
            ],
            account: { visits: [{ ...SERVER_ROWS.visits, destName: 'stale server' }] },
            local: { walk_visits: JSON.stringify([localVisit]) },
        });
        expect(storedSection('walk_visits')).toEqual([localVisit]);
    });

    test('a queued put with no local row still takes the server row', async () => {
        await reload({
            outbox: [['visits', 'put', 'x', localVisit]],
            account: { visits: [SERVER_ROWS.visits] },
        });
        expect(storedSection('walk_visits').map(row => row.id)).toEqual(['x']);
    });
});

describe('the pump waits for the merge', () => {
    test('a delete made while the GET is in flight stays queued until the merge has seen it', async () => {
        let answerGet;
        global.fetch = vi.fn((url, opts = {}) => {
            if ((opts.method || 'GET') === 'GET') {
                return new Promise((res) => { answerGet = res; });
            }
            return Promise.resolve(jsonResponse({}));
        });
        seedSync({ ...boundPage(), routes: undefined });
        const init = window.WanderSync.init();

        window.WanderSync.mutate('visits', 'delete', 'x');
        await drainFlushPump();
        expect(sentRoutes({ method: 'DELETE' })).toEqual([]);

        answerGet(jsonResponse(accountBody({ visits: [SERVER_ROWS.visits] })));
        await init;
        await drainFlushPump();

        expect(storedSection('walk_visits')).toEqual([]);
        expect(sentRoutes({ method: 'DELETE' })).toEqual(['DELETE ' + ACCOUNT_URL + '/visits/x']);
        expect(window.WanderSync._outbox.peek()).toEqual([]);
    });

    test('a failed GET still releases the queue', async () => {
        const page = boundPage({
            stored: { [OUTBOX_KEY]: outboxOf(['visits', 'delete', 'x']) },
            reply: { status: 500 },
        });
        page.routes['DELETE ' + ACCOUNT_URL + '/visits/x'] = {};
        await initSync(page);
        await drainFlushPump();
        expect(window.WanderSync._outbox.peek()).toEqual([]);
    });

    test('a rejected state machine still releases the queue', async () => {
        const page = boundPage();
        page.routes['DELETE ' + ACCOUNT_URL + '/visits/x'] = {};
        seedSync(page);
        await window.WanderSync._runInit();
        window.WanderSync._runInit = () => Promise.reject(new Error('boom'));

        await expect(window.WanderSync.init()).rejects.toThrow('boom');
        window.WanderSync.mutate('visits', 'delete', 'x');
        await drainFlushPump();
        expect(window.WanderSync._outbox.peek()).toEqual([]);
    });
});

describe('outbox entries reach real server routes', () => {
    test('every section flushes to a path sections.ts registers', async () => {
        const src = readFileSync(resolve(process.cwd(), 'server/src/routes/sections.ts'), 'utf8');
        const registered = [...src.matchAll(/^\s+path: '([^']+)',$/gm)].map(m => m[1]);
        expect(registered).toHaveLength(4);

        await reload({ outbox: [], account: {} });
        const sections = window.SyncSections.DATA_SECTIONS;
        sections.forEach(section => window.WanderSync.mutate(section, 'delete', 'x'));
        await drainFlushPump();

        const flushed = sentRequests({ method: 'DELETE' }).map(({ path }) => path.split('/').at(-2));
        expect(new Set(flushed)).toEqual(new Set(registered));
    });
});
