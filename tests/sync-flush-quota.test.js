/**
 * Tests for sync-flush.js when the account (409) or the whole service (507) is
 * full: the server refuses a
 * growing PUT because of what the account already stores, so the put is held in
 * the outbox, everything behind it still goes out, and it is retried once a
 * delete has freed space or the page is loaded again.
 */

import { describe, test, expect, vi, beforeEach } from 'vitest';
import {
    installSyncLifecycle, loadSync, mockFetch, drainFlushPump, setupAccepted, accountBody,
    OUTBOX_KEY, outbox, storedSection,
} from './helpers/sync-harness.js';
import { jsonResponse } from './helpers/fetch-stub.js';
import { installToastStubs } from './helpers/toast-stubs.js';

installSyncLifecycle();

const queuedIds = () => outbox().map(e => e.id);
const mutate = (...args) => window.WanderSync.mutate(...args);
// Local row first, then the mutation — the order sync-helpers.js writes in.
const saveVisits = (rows) => localStorage.setItem('walk_visits', JSON.stringify(rows));
const put = (id, data) => {
    saveVisits([...storedSection('walk_visits').filter(v => v.id !== id), { id, ...data }]);
    mutate('visits', 'put', id, { id, ...data });
};
const del = (id) => {
    saveVisits(storedSection('walk_visits').filter(v => v.id !== id));
    mutate('visits', 'delete', id);
};

let errors;
beforeEach(() => {
    ({ errors } = installToastStubs());
    vi.spyOn(console, 'warn').mockImplementation(() => {});
});

// A server holding `rows` with room for `cap` of them: a PUT of a new id past the
// cap is a 409 (or fullStatus), an update or a delete always lands. `log` records each write.
function installServer({ rows, cap, fullStatus = 409 }) {
    const server = { rows: new Map(rows.map(id => [id, { id }])), cap, log: [] };
    global.fetch = vi.fn((url, opts = {}) => {
        const method = opts.method || 'GET';
        if (method === 'GET') {
            return Promise.resolve(jsonResponse(accountBody()));
        }
        const id = url.split('/').pop();
        let status = 204;
        if (method === 'DELETE') { server.rows.delete(id); }
        else if (!server.rows.has(id) && server.rows.size >= server.cap) { status = fullStatus; }
        else { server.rows.set(id, JSON.parse(opts.body)); }
        server.log.push(`${method} ${id} ${status}`);
        return Promise.resolve(jsonResponse({}, { status }));
    });
    return server;
}

describe('409: cloud account is full', () => {
    test('keeps the rejected puts, tries each once and says so once', async () => {
        await setupAccepted('rugged-pine-42');
        const server = installServer({ rows: ['old'], cap: 1 });
        put('a');
        put('b');
        await drainFlushPump();

        expect(server.log).toEqual(['PUT a 409', 'PUT b 409']);
        expect(queuedIds()).toEqual(['a', 'b']);
        expect(errors).toHaveLength(1);
        expect(errors[0]).toMatch(/cloud backup is full/i);
    });

    test('a put the server still accepts goes out past a held one', async () => {
        await setupAccepted('rugged-pine-42');
        const server = installServer({ rows: ['old'], cap: 1 });
        put('a');
        put('old', { edited: true });
        await drainFlushPump();

        expect(server.rows.get('old')).toEqual({ id: 'old', edited: true });
        expect(queuedIds()).toEqual(['a']);
    });

    test('a delete goes past the held put, which is then sent', async () => {
        await setupAccepted('rugged-pine-42');
        const server = installServer({ rows: ['old'], cap: 1 });
        put('a');
        await drainFlushPump();
        del('old');
        await drainFlushPump();

        expect(server.log).toEqual(['PUT a 409', 'DELETE old 204', 'PUT a 204']);
        expect(queuedIds()).toEqual([]);
    });

    test('held puts are retried once per batch of deletes, not once per delete', async () => {
        await setupAccepted('rugged-pine-42');
        const server = installServer({ rows: ['o1', 'o2'], cap: 0 });
        put('a');
        put('b');
        del('o1');
        del('o2');
        await drainFlushPump();

        expect(server.log).toEqual([
            'PUT a 409', 'DELETE o1 204', 'DELETE o2 204', 'PUT b 409', 'PUT a 409',
        ]);
        expect(queuedIds()).toEqual(['a', 'b']);
        expect(errors).toHaveLength(1);
    });

    test('the next page load retries a held put', async () => {
        await setupAccepted('rugged-pine-42');
        const server = installServer({ rows: ['old'], cap: 1 });
        put('a');
        await drainFlushPump();
        server.cap = 2;

        loadSync();
        await window.WanderSync.init();
        await drainFlushPump();

        expect(server.log).toEqual(['PUT a 409', 'PUT a 204']);
        expect(queuedIds()).toEqual([]);
    });

    test('warns again when the account fills up after a full drain', async () => {
        await setupAccepted('rugged-pine-42');
        installServer({ rows: ['old'], cap: 1 });
        put('a');
        await drainFlushPump();
        del('old');
        await drainFlushPump();
        expect(queuedIds()).toEqual([]);

        put('b');
        await drainFlushPump();
        expect(errors).toHaveLength(2);
    });
});

describe('507: the whole backup service is full', () => {
    test('holds the put, lets the rest through, and does not tell the user to delete walks', async () => {
        await setupAccepted('rugged-pine-42');
        const server = installServer({ rows: ['old', 'gone'], cap: 0, fullStatus: 507 });
        put('a');
        put('old', { edited: true });
        del('gone');
        await drainFlushPump();

        expect(server.log.slice(0, 3)).toEqual(['PUT a 507', 'DELETE gone 204', 'PUT old 204']);
        expect(queuedIds()).toEqual(['a']);
        expect(errors).toHaveLength(1);
        expect(errors[0]).toMatch(/this device only/i);
        expect(errors[0]).not.toMatch(/delete/i);
    });
});

describe('retrying held puts stays cheap', () => {
    test('a delete that landed before the put was held buys it no retry', async () => {
        await setupAccepted('rugged-pine-42');
        const server = installServer({ rows: ['old', 'kept'], cap: 1 });
        del('old');
        put('a');
        await drainFlushPump();
        expect(server.log).toEqual(['DELETE old 204', 'PUT a 409']);
    });

    test('a retry pass stops at the first refusal in a section but still tries the others', async () => {
        await setupAccepted('rugged-pine-42');
        const server = installServer({ rows: ['old'], cap: 0 });
        ['a', 'b', 'c'].forEach(id => put(id));
        localStorage.setItem('walk_history', JSON.stringify([{ id: 'h' }]));
        mutate('history', 'put', 'h', { id: 'h' });
        await drainFlushPump();
        server.log.length = 0;

        del('old');
        await drainFlushPump();
        expect(server.log).toEqual(['DELETE old 204', 'PUT a 409', 'PUT h 409']);
        expect(queuedIds()).toEqual(['a', 'b', 'c', 'h']);

        // The skipped ones are still held, not forgotten.
        server.cap = 9;
        del('gone');
        await drainFlushPump();
        expect(queuedIds()).toEqual([]);
        expect([...server.rows.keys()].sort()).toEqual(['a', 'b', 'c', 'h']);
    });
});

describe('a held put does not keep a second copy of the row', () => {
    const line = Array.from({ length: 500 }, (_, i) => [25 + i / 1e4, 62]);

    test('drops the payload while held and sends the local row on retry', async () => {
        await setupAccepted('rugged-pine-42');
        const server = installServer({ rows: ['old'], cap: 1 });
        put('a', { routeCoords: line });
        await drainFlushPump();
        expect(localStorage.getItem(OUTBOX_KEY).length).toBeLessThan(200);

        del('old');
        await drainFlushPump();
        expect(server.rows.get('a')).toEqual({ id: 'a', routeCoords: line });
        expect(queuedIds()).toEqual([]);
    });

    test('the retry sends the held walk, not another stored one', async () => {
        await setupAccepted('rugged-pine-42');
        const server = installServer({ rows: ['old'], cap: 2 });
        put('first', { destName: 'Harju' });
        put('a', { destName: 'Laajavuori' });
        await drainFlushPump();
        expect(queuedIds()).toEqual(['a']);

        del('old');
        await drainFlushPump();
        expect(server.rows.get('a')).toEqual({ id: 'a', destName: 'Laajavuori' });
    });

    test('an entry queued without a queue id is held the same way, once', async () => {
        await setupAccepted('rugged-pine-42');
        const server = installServer({ rows: ['old'], cap: 1 });
        saveVisits([{ id: 'a', routeCoords: line }]);
        localStorage.setItem(OUTBOX_KEY, JSON.stringify([
            { section: 'visits', op: 'put', id: 'a', data: { id: 'a', routeCoords: line } },
        ]));
        window.dispatchEvent(new Event('online'));
        await drainFlushPump();

        expect(server.log).toEqual(['PUT a 409']);
        expect(localStorage.getItem(OUTBOX_KEY).length).toBeLessThan(200);
    });

    test('keeps the payload when the row is not in local storage', async () => {
        await setupAccepted('rugged-pine-42');
        const server = installServer({ rows: ['old'], cap: 1 });
        mutate('visits', 'put', 'a', { id: 'a', v: 1 });
        await drainFlushPump();
        del('old');
        await drainFlushPump();
        expect(server.rows.get('a')).toEqual({ id: 'a', v: 1 });
    });

    test('a held put whose local row has since gone is dropped, not sent empty', async () => {
        await setupAccepted('rugged-pine-42');
        const server = installServer({ rows: ['old'], cap: 1 });
        put('a');
        await drainFlushPump();
        saveVisits([]);
        del('old');
        await drainFlushPump();
        expect(server.log).toEqual(['PUT a 409', 'DELETE old 204']);
        expect(queuedIds()).toEqual([]);
    });
});

describe('a later op on the same row replaces a held put', () => {
    test('deleting a walk whose put is held does not bring it back on retry', async () => {
        await setupAccepted('rugged-pine-42');
        const server = installServer({ rows: ['old'], cap: 1 });
        put('a');
        await drainFlushPump();
        server.cap = 2;
        del('a');
        await drainFlushPump();

        expect(server.log).toEqual(['PUT a 409', 'DELETE a 204']);
        expect(server.rows.has('a')).toBe(false);
        expect(queuedIds()).toEqual([]);
    });

    test('a newer put that lands is not overwritten by the older held one', async () => {
        await setupAccepted('rugged-pine-42');
        const server = installServer({ rows: ['old'], cap: 1 });
        put('a', { v: 1 });
        await drainFlushPump();
        server.cap = 2;
        put('a', { v: 2 });
        await drainFlushPump();
        del('old');
        await drainFlushPump();

        expect(server.rows.get('a')).toEqual({ id: 'a', v: 2 });
        expect(queuedIds()).toEqual([]);
    });

    test('a held put for the same id in another section is left alone', async () => {
        await setupAccepted('rugged-pine-42');
        mockFetch({
            'PUT /wander/api/rugged-pine-42/visits/a': { status: 409 },
            'DELETE /wander/api/rugged-pine-42/history/a': { status: 204 },
        });
        put('a');
        mutate('history', 'delete', 'a');
        await drainFlushPump();
        expect(queuedIds()).toEqual(['a']);
    });
});
