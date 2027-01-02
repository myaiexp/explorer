/**
 * Tests for sync-flush.js / sync-outbox.js when the queue changes under an
 * in-flight request. The outbox is one localStorage key shared by every tab,
 * while the single-flight guard is per page, so a finished send may only remove
 * the entry it sent — never whatever is at the head by then.
 */

import { describe, test, expect, vi, afterEach } from 'vitest';
import {
    installSyncLifecycle, drainFlushPump, expectNextSendAfter, setupAccepted, mockFetch, okFetch, parkRequest,
    OUTBOX_KEY, outbox, sentRequests, sentRoutes,
} from './helpers/sync-harness.js';
import { installToastStubs } from './helpers/toast-stubs.js';

installSyncLifecycle();

const VISITS = '/wander/api/rugged-pine-42/visits/';

// What another tab does when its own send of the head completes.
function otherTabRemovesHead() {
    localStorage.setItem(OUTBOX_KEY, JSON.stringify(outbox().slice(1)));
}

describe('queue changed by another tab while a request is in flight', () => {
    test('the next entry survives and is sent when the sent entry is already gone', async () => {
        await setupAccepted('rugged-pine-42');
        const { release } = parkRequest();
        window.WanderSync.mutate('visits', 'put', 'x', { id: 'x' });
        window.WanderSync.mutate('visits', 'put', 'y', { id: 'y' });
        await drainFlushPump();

        otherTabRemovesHead();
        release();
        await drainFlushPump();

        expect(sentRoutes()).toEqual([`PUT ${VISITS}x`, `PUT ${VISITS}y`]);
        expect(outbox()).toEqual([]);
    });

    test('entries queued without a queue id by an older version are matched by content', async () => {
        await setupAccepted('rugged-pine-42');
        const { release } = parkRequest();
        localStorage.setItem(OUTBOX_KEY, JSON.stringify([
            { section: 'visits', op: 'put', id: 'x', data: { id: 'x' } },
            { section: 'visits', op: 'delete', id: 'y' },
        ]));
        window.dispatchEvent(new Event('online'));
        await drainFlushPump();

        otherTabRemovesHead();
        release();
        await drainFlushPump();

        expect(sentRoutes()).toEqual([`PUT ${VISITS}x`, `DELETE ${VISITS}y`]);
        expect(outbox()).toEqual([]);
    });

    test('an entry enqueued after the queue was cleared is not removed by the old request', async () => {
        await setupAccepted('rugged-pine-42');
        const { release } = parkRequest();
        window.WanderSync.mutate('visits', 'put', 'x', { id: 'x' });
        await drainFlushPump();

        // Same row, same content: only the queue id tells the two apart.
        localStorage.removeItem(OUTBOX_KEY);
        window.WanderSync.mutate('visits', 'put', 'x', { id: 'x' });
        release();
        await drainFlushPump();

        expect(sentRoutes()).toEqual([`PUT ${VISITS}x`, `PUT ${VISITS}x`]);
        expect(outbox()).toEqual([]);
    });
});

describe('row changed again while its put is in flight', () => {
    // Landing retires the older entries queued for the row, never the newer ones.
    test.each([
        ['an edit', ['visits', 'put', 'x', { id: 'x', v: 2 }], `PUT ${VISITS}x`],
        ['a delete', ['visits', 'delete', 'x'], `DELETE ${VISITS}x`],
    ])('%s is still sent after the put lands', async (_what, change, route) => {
        await setupAccepted('rugged-pine-42');
        const { release } = parkRequest();
        window.WanderSync.mutate('visits', 'put', 'x', { id: 'x', v: 1 });
        await drainFlushPump();

        window.WanderSync.mutate(...change);
        release();
        await drainFlushPump();

        expect(sentRoutes()).toEqual([`PUT ${VISITS}x`, route]);
        expect(sentRequests().at(-1).body).toEqual(change[3]);
        expect(outbox()).toEqual([]);
    });
});

describe('row deleted while its put is in flight', () => {
    // The refused put keeps its payload, because its local row is already gone. Sent
    // again after the delete, it would bring the walk back in the cloud.
    test('a put refused for lack of space is not sent again after the delete', async () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        installToastStubs();
        await setupAccepted('rugged-pine-42');
        const { release } = parkRequest();
        window.WanderSync.mutate('visits', 'put', 'x', { id: 'x' });
        await drainFlushPump();

        window.WanderSync.mutate('visits', 'delete', 'x');
        release({ status: 409 });
        await drainFlushPump();

        expect(sentRoutes()).toEqual([`PUT ${VISITS}x`, `DELETE ${VISITS}x`]);
        expect(outbox()).toEqual([]);
    });
});

describe('row changed again while its put is held for lack of space', () => {
    test('a newer put the server rejects leaves the held one to be retried', async () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        installToastStubs();
        await setupAccepted('rugged-pine-42');
        mockFetch({
            [`PUT ${VISITS}x`]: [{ status: 409 }, { status: 400 }, { status: 204 }],
            [`DELETE ${VISITS}old`]: { status: 204 },
        });
        window.WanderSync.mutate('visits', 'put', 'x', { id: 'x', v: 1 });
        window.WanderSync.mutate('visits', 'put', 'x', { id: 'x', v: 2 });
        await drainFlushPump();
        expect(outbox().map(e => e.data)).toEqual([{ id: 'x', v: 1 }]);

        window.WanderSync.mutate('visits', 'delete', 'old');
        await drainFlushPump();
        expect(sentRequests().at(-1)).toMatchObject({ method: 'PUT', body: { id: 'x', v: 1 } });
        expect(outbox()).toEqual([]);
    });
});

describe('cross-tab flush lock', () => {
    afterEach(() => { delete navigator.locks; });

    function installLocks(request) {
        Object.defineProperty(navigator, 'locks', { value: { request }, configurable: true });
    }

    test('sends nothing while another tab holds the lock, then sends only what is left', async () => {
        await setupAccepted('rugged-pine-42');
        const lock = Promise.withResolvers();
        installLocks(vi.fn((name, cb) => lock.promise.then(cb)));
        okFetch();

        window.WanderSync.mutate('visits', 'put', 'x', { id: 'x' });
        window.WanderSync.mutate('visits', 'put', 'y', { id: 'y' });
        await drainFlushPump();
        expect(global.fetch).not.toHaveBeenCalled();

        otherTabRemovesHead();
        lock.resolve();
        await drainFlushPump();
        expect(sentRoutes()).toEqual([`PUT ${VISITS}y`]);
        expect(outbox()).toEqual([]);
    });

    test('a queue emptied during the wait sends nothing, and the next change still goes out', async () => {
        await setupAccepted('rugged-pine-42');
        const lock = Promise.withResolvers();
        installLocks(vi.fn((name, cb) => lock.promise.then(cb)));
        okFetch();
        window.WanderSync.mutate('visits', 'put', 'x', { id: 'x' });
        const drained = window.WanderSync._outbox.whenDrained();
        await drainFlushPump();

        otherTabRemovesHead();
        lock.resolve();
        await drained;
        expect(global.fetch).not.toHaveBeenCalled();

        window.WanderSync.mutate('visits', 'put', 'y', { id: 'y' });
        await drainFlushPump();
        expect(sentRoutes()).toEqual([`PUT ${VISITS}y`]);
    });

    test('holds the lock until the request has been answered', async () => {
        await setupAccepted('rugged-pine-42');
        let released = false;
        installLocks((name, cb) => Promise.resolve().then(cb).then(() => { released = true; }));
        const { release } = parkRequest();

        window.WanderSync.mutate('visits', 'put', 'x', { id: 'x' });
        await drainFlushPump();
        expect(global.fetch).toHaveBeenCalledTimes(1);
        expect(released).toBe(false);

        release();
        await drainFlushPump();
        expect(released).toBe(true);
        expect(outbox()).toEqual([]);
    });

    test('a refused lock request backs off and retries instead of wedging the pump', async () => {
        vi.useFakeTimers();
        await setupAccepted('rugged-pine-42');
        let calls = 0;
        installLocks((name, cb) => (++calls === 1
            ? Promise.reject(new DOMException('nope', 'InvalidStateError'))
            : Promise.resolve().then(cb)));
        okFetch();

        window.WanderSync.mutate('visits', 'put', 'x', { id: 'x' });
        expect(global.fetch).not.toHaveBeenCalled();
        await expectNextSendAfter(1000);
        expect(sentRoutes()).toEqual([`PUT ${VISITS}x`]);
        expect(outbox()).toEqual([]);
    });
});
