/**
 * Tests for sync-flush.js / sync-outbox.js when the queue changes under an
 * in-flight request. The outbox is one localStorage key shared by every tab,
 * while the single-flight guard is per page, so a finished send may only remove
 * the entry it sent — never whatever is at the head by then.
 */

import { describe, test, expect, vi, afterEach } from 'vitest';
import { installSyncLifecycle, drainFlushPump, setupAccepted } from './helpers/sync-harness.js';
import { jsonResponse } from './helpers/fetch-stub.js';

installSyncLifecycle();

const KEY = 'walk_sync_outbox';
const queue = () => JSON.parse(localStorage.getItem(KEY) || '[]');
const queuedIds = () => queue().map(e => e.id);
const sent = () => global.fetch.mock.calls.map(([url, opts]) => `${opts.method} ${url.split('/').pop()}`);

// Answers every request 204, but parks the first one until release() is called.
function parkFirstRequest() {
    let release;
    const parked = new Promise(resolve => { release = () => resolve(jsonResponse({}, { status: 204 })); });
    let calls = 0;
    global.fetch = vi.fn(() => (++calls === 1
        ? parked
        : Promise.resolve(jsonResponse({}, { status: 204 }))));
    return release;
}

// What another tab does when its own send of the head completes.
function otherTabRemovesHead() {
    localStorage.setItem(KEY, JSON.stringify(queue().slice(1)));
}

describe('queue changed by another tab while a request is in flight', () => {
    test('the next entry survives and is sent when the sent entry is already gone', async () => {
        await setupAccepted('rugged-pine-42');
        const release = parkFirstRequest();
        window.WanderSync.mutate('visits', 'put', 'x', { id: 'x' });
        window.WanderSync.mutate('visits', 'put', 'y', { id: 'y' });
        await drainFlushPump();

        otherTabRemovesHead();
        release();
        await drainFlushPump();

        expect(sent()).toEqual(['PUT x', 'PUT y']);
        expect(queue()).toEqual([]);
    });

    test('entries queued without a queue id by an older version are matched by content', async () => {
        await setupAccepted('rugged-pine-42');
        const release = parkFirstRequest();
        localStorage.setItem(KEY, JSON.stringify([
            { section: 'visits', op: 'put', id: 'x', data: { id: 'x' } },
            { section: 'visits', op: 'delete', id: 'y' },
        ]));
        window.dispatchEvent(new Event('online'));
        await drainFlushPump();

        otherTabRemovesHead();
        release();
        await drainFlushPump();

        expect(sent()).toEqual(['PUT x', 'DELETE y']);
        expect(queue()).toEqual([]);
    });

    test('an entry enqueued after the queue was cleared is not removed by the old request', async () => {
        await setupAccepted('rugged-pine-42');
        const release = parkFirstRequest();
        window.WanderSync.mutate('visits', 'put', 'x', { id: 'x' });
        await drainFlushPump();

        // Same row, same content: only the queue id tells the two apart.
        localStorage.removeItem(KEY);
        window.WanderSync.mutate('visits', 'put', 'x', { id: 'x' });
        release();
        await drainFlushPump();

        expect(sent()).toEqual(['PUT x', 'PUT x']);
        expect(queue()).toEqual([]);
    });
});

describe('cross-tab flush lock', () => {
    afterEach(() => { delete navigator.locks; });

    function installLocks(request) {
        Object.defineProperty(navigator, 'locks', { value: { request }, configurable: true });
    }

    test('sends nothing while another tab holds the lock, then sends only what is left', async () => {
        await setupAccepted('rugged-pine-42');
        let grant;
        const held = new Promise(resolve => { grant = resolve; });
        installLocks(vi.fn((name, cb) => held.then(cb)));
        global.fetch = vi.fn(() => Promise.resolve(jsonResponse({}, { status: 204 })));

        window.WanderSync.mutate('visits', 'put', 'x', { id: 'x' });
        window.WanderSync.mutate('visits', 'put', 'y', { id: 'y' });
        await drainFlushPump();
        expect(global.fetch).not.toHaveBeenCalled();

        otherTabRemovesHead();
        grant();
        await drainFlushPump();
        expect(sent()).toEqual(['PUT y']);
        expect(queue()).toEqual([]);
    });

    test('holds the lock until the request has been answered', async () => {
        await setupAccepted('rugged-pine-42');
        let released = false;
        installLocks((name, cb) => Promise.resolve().then(cb).then(() => { released = true; }));
        const release = parkFirstRequest();

        window.WanderSync.mutate('visits', 'put', 'x', { id: 'x' });
        await drainFlushPump();
        expect(global.fetch).toHaveBeenCalledTimes(1);
        expect(released).toBe(false);

        release();
        await drainFlushPump();
        expect(released).toBe(true);
        expect(queuedIds()).toEqual([]);
    });

    test('a refused lock request backs off and retries instead of wedging the pump', async () => {
        vi.useFakeTimers();
        await setupAccepted('rugged-pine-42');
        let calls = 0;
        installLocks((name, cb) => (++calls === 1
            ? Promise.reject(new DOMException('nope', 'InvalidStateError'))
            : Promise.resolve().then(cb)));
        global.fetch = vi.fn(() => Promise.resolve(jsonResponse({}, { status: 204 })));

        window.WanderSync.mutate('visits', 'put', 'x', { id: 'x' });
        await vi.advanceTimersByTimeAsync(999);
        expect(global.fetch).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(sent()).toEqual(['PUT x']);
        expect(queue()).toEqual([]);
    });
});
