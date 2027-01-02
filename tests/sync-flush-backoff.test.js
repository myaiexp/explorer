/**
 * Tests for sync-flush.js retrying and draining — DELETE entries, the backoff
 * ladder, FIFO drain, the 'online' recovery and the single-flight guard. Driven
 * through WanderSync as in sync-flush.test.js.
 */

import { describe, test, expect, vi } from 'vitest';
import {
    installSyncLifecycle, mockFetch, parkRequest, drainFlushPump, flushMicrotasks,
    expectNextSendAfter, setupAccepted, accountBody, OUTBOX_KEY, outbox, outboxOf, sentRequests, sentRoutes,
} from './helpers/sync-harness.js';
import { abortError } from './helpers/fetch-stub.js';
import { installToastStubs } from './helpers/toast-stubs.js';

installSyncLifecycle();

const PUT_UUID_1 = 'PUT /wander/api/rugged-pine-42/visits/uuid-1';

// ── Outbox flush: DELETE op, 5xx backoff, multi-entry drain ────────────

describe('outbox flush DELETE / backoff / drain', () => {
    test('delete op sends DELETE with no body and clears entry on 204', async () => {
        await setupAccepted('rugged-pine-42');
        mockFetch({ 'DELETE /wander/api/rugged-pine-42/visits/uuid-del': { status: 204 } });
        window.WanderSync.mutate('visits', 'delete', 'uuid-del', undefined);
        await drainFlushPump();

        const [deletion] = sentRequests({ method: 'DELETE' });
        expect(deletion.path).toBe('/wander/api/rugged-pine-42/visits/uuid-del');
        expect(deletion.body).toBeUndefined();
        expect(outbox()).toEqual([]);
    });

    test('5xx triggers first backoff step (1000ms) then retry succeeds', async () => {
        vi.useFakeTimers();
        await setupAccepted('rugged-pine-42');

        mockFetch({ [PUT_UUID_1]: [{ status: 500 }, { status: 204 }] });

        window.WanderSync.mutate('visits', 'put', 'uuid-1', { id: 'uuid-1' });
        await flushMicrotasks();

        expect(global.fetch).toHaveBeenCalledTimes(1);
        expect(outbox()).toHaveLength(1);

        // BACKOFF_STEPS[0] is exactly 1000ms — retry must NOT fire before then.
        // Mutating the first backoff step (e.g. 1000 → 500) makes this RED.
        await expectNextSendAfter(1000);
        expect(outbox()).toHaveLength(0);
    });

    // apiFetch rejection (network down, fetchWithTimeout AbortError) must
    // clear _flushing and arm the 1s backoff. If .catch left _flushing true,
    // the timer's flushNext would no-op and freeze the durable queue.
    // net.js exists so a hung request becomes this reject.
    test('fetch AbortError clears _flushing and retries after 1s backoff', async () => {
        vi.useFakeTimers();
        await setupAccepted('rugged-pine-42');

        mockFetch({ [PUT_UUID_1]: [abortError(), { status: 204 }] });

        window.WanderSync.mutate('visits', 'put', 'uuid-1', { id: 'uuid-1' });
        await flushMicrotasks();

        expect(global.fetch).toHaveBeenCalledTimes(1);
        expect(outbox()).toHaveLength(1);

        await expectNextSendAfter(1000);
        expect(outbox()).toHaveLength(0);
    });

    test('consecutive 5xx climb the whole backoff ladder and stay at the 60 s cap', async () => {
        vi.useFakeTimers();
        await setupAccepted('rugged-pine-42');

        // The second 60000 is the cap: the ladder has no step past it.
        const waits = [1000, 2000, 4000, 8000, 16000, 60000, 60000];

        // Every attempt 500s. A missing delay makes the pump retry in microtasks
        // forever, which no test timeout can interrupt, so the server stops
        // answering once the ladder is climbed.
        const failures = Array(waits.length + 1).fill({ status: 500 });
        mockFetch({ [PUT_UUID_1]: [...failures, 'HANG'] });

        window.WanderSync.mutate('visits', 'put', 'uuid-1', { id: 'uuid-1' });
        await flushMicrotasks();
        expect(global.fetch).toHaveBeenCalledTimes(1);

        for (const wait of waits) await expectNextSendAfter(wait);
        expect(outbox()).toHaveLength(1);
    });

    test('two queued entries drain in order via post-flush reschedule', async () => {
        await setupAccepted('rugged-pine-42');
        mockFetch({
            'PUT /wander/api/rugged-pine-42/visits/uuid-1': { status: 204 },
            'PUT /wander/api/rugged-pine-42/visits/uuid-2': { status: 204 },
        });

        window.WanderSync.mutate('visits', 'put', 'uuid-1', { id: 'uuid-1' });
        window.WanderSync.mutate('visits', 'put', 'uuid-2', { id: 'uuid-2' });
        // Both enqueued synchronously before the async flush drains either
        expect(outbox()).toHaveLength(2);

        await drainFlushPump();


        // FIFO order proves the post-success scheduleFlush(0) reschedule fired for entry 2
        expect(sentRoutes({ method: 'PUT' })).toEqual([
            'PUT /wander/api/rugged-pine-42/visits/uuid-1',
            'PUT /wander/api/rugged-pine-42/visits/uuid-2',
        ]);
        expect(outbox()).toEqual([]);
    });

    test('_outbox.whenDrained() resolves once the queue drains (event-based, not polled)', async () => {
        await setupAccepted('rugged-pine-42');
        mockFetch({
            'PUT /wander/api/rugged-pine-42/visits/uuid-1': { status: 204 },
            'PUT /wander/api/rugged-pine-42/visits/uuid-2': { status: 204 },
        });
        window.WanderSync.mutate('visits', 'put', 'uuid-1', { id: 'uuid-1' });
        window.WanderSync.mutate('visits', 'put', 'uuid-2', { id: 'uuid-2' });
        expect(outbox()).toHaveLength(2);
        // Awaiting the returned promise must resolve when settleFlushWaiters fires
        // on the fully-drained outbox — no 10 ms polling tick involved.
        await window.WanderSync._outbox.whenDrained();
        expect(outbox()).toEqual([]);
    });

    test('_outbox.whenDrained() resolves immediately when the outbox is already empty', async () => {
        await setupAccepted('rugged-pine-42');
        await expect(window.WanderSync._outbox.whenDrained()).resolves.toBeUndefined();
    });
});

// ── recovery + single-flight ──────────────────────────────────────────────────

describe('flush pump recovery and single-flight guard', () => {
    // The window 'online' handler resets backoff and reschedules a flush. Each
    // loadSync() retires the previous instance (WanderSync._destroy → the
    // worker's destroy()), so exactly one live handler exists here — before that
    // fix, ~90 stale workers also answered this event and raced on the shared
    // outbox key.
    test('online event triggers a flush of the pending outbox', async () => {
        await setupAccepted('rugged-pine-42');
        localStorage.setItem(OUTBOX_KEY, outboxOf(['visits', 'put', 'uuid-on', { id: 'uuid-on' }]));
        mockFetch({ 'PUT /wander/api/rugged-pine-42/visits/uuid-on': { status: 204 } });
        window.dispatchEvent(new Event('online'));
        await drainFlushPump();
        // Exactly one PUT — a leaked listener from an earlier loadSync() would add
        // its own request for the same entry against a stale username.
        expect(sentRoutes({ method: 'PUT' })).toEqual(['PUT /wander/api/rugged-pine-42/visits/uuid-on']);
        expect(outbox()).toEqual([]);
    });

    // Two failed attempts leave the pump waiting out the 2000 ms step. While that
    // timer is set scheduleFlush() returns early, so 'online' has to cancel it.
    async function failTwice(thenReply) {
        vi.useFakeTimers();
        await setupAccepted('rugged-pine-42');
        mockFetch({ [PUT_UUID_1]: ['OFFLINE', 'OFFLINE', thenReply] });

        window.WanderSync.mutate('visits', 'put', 'uuid-1', { id: 'uuid-1' });
        await flushMicrotasks();
        await vi.advanceTimersByTimeAsync(1000);
        await flushMicrotasks();
        expect(global.fetch).toHaveBeenCalledTimes(2);
    }

    test('online event cuts a pending backoff short', async () => {
        await failTwice({ status: 204 });

        window.dispatchEvent(new Event('online'));
        await flushMicrotasks();          // the clock has not moved

        expect(global.fetch).toHaveBeenCalledTimes(3);
        expect(sentRoutes()[2]).toBe(PUT_UUID_1);
        expect(outbox()).toEqual([]);

        await vi.advanceTimersByTimeAsync(2000);
        await flushMicrotasks();
        expect(global.fetch).toHaveBeenCalledTimes(3);
    });

    test('a failure after reconnecting restarts the ladder and leaves no old timer', async () => {
        await failTwice('OFFLINE');

        window.dispatchEvent(new Event('online'));
        await flushMicrotasks();
        expect(global.fetch).toHaveBeenCalledTimes(3);

        // Back to the 1000 ms step, not on to 4000.
        await expectNextSendAfter(1000);

        // The next wait is 2000 ms. The cancelled timer was due 1000 ms into it, and
        // with the entry still queued it would send a request.
        await expectNextSendAfter(2000);
    });

    // A retired instance must be fully inert: its 'online' listener is detached
    // and its worker refuses to schedule, so nothing can touch the shared outbox
    // after the next loadSync() replaces it.
    test('a retired instance ignores online events and leaves the outbox alone', async () => {
        await setupAccepted('rugged-pine-42');
        const stale = window.WanderSync;
        localStorage.setItem(OUTBOX_KEY, outboxOf(['visits', 'put', 'uuid-stale', { id: 'uuid-stale' }]));
        const fetchSpy = vi.fn();
        global.fetch = fetchSpy;

        stale._destroy();
        window.dispatchEvent(new Event('online'));
        await stale._outbox.whenDrained();          // resolves rather than hanging
        await drainFlushPump();

        expect(fetchSpy).not.toHaveBeenCalled();
        expect(outbox()).toHaveLength(1);
    });

    // Two back-to-back mutations must not double-flush the first entry. A
    // never-resolving fetch keeps the first flush in-flight; the flushNext
    // _flushing guard collapses the duplicate schedule to a single request.
    test('back-to-back mutations issue only one in-flight request for the first entry', async () => {
        await setupAccepted('rugged-pine-42');
        parkRequest(); // never released → flush stays in-flight
        window.WanderSync.mutate('visits', 'put', 'uuid-1', { id: 'uuid-1' });
        window.WanderSync.mutate('visits', 'put', 'uuid-2', { id: 'uuid-2' });
        await drainFlushPump();
        expect(sentRoutes()).toEqual(['PUT /wander/api/rugged-pine-42/visits/uuid-1']);
    });
});

// An answer that is not a server fault starts the 1 s, 2 s, 4 s ladder over.
describe('the backoff ladder starts over', () => {
    const PUT_UUID_2 = 'PUT /wander/api/rugged-pine-42/visits/uuid-2';
    const FAULT = { status: 500 };

    // Two faults, then `answer` to the third try of uuid-1.
    async function climbThenAnswer(answer, routes) {
        vi.useFakeTimers();
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        installToastStubs();
        await setupAccepted('rugged-pine-42');
        mockFetch({ [PUT_UUID_1]: [FAULT, FAULT, answer, FAULT, { status: 204 }], ...routes });
        window.WanderSync.mutate('visits', 'put', 'uuid-1', { id: 'uuid-1' });
        await flushMicrotasks();
        await expectNextSendAfter(1000);
        await expectNextSendAfter(2000);
    }

    test.each([
        ['landed', 204, []],
        ['was dropped', 400, []],
        ['was held for lack of space', 409, ['uuid-1']],
    ])('after an entry %s', async (_what, status, left) => {
        await climbThenAnswer({ status }, { [PUT_UUID_2]: [FAULT, { status: 204 }] });
        window.WanderSync.mutate('visits', 'put', 'uuid-2', { id: 'uuid-2' });
        await flushMicrotasks();
        await expectNextSendAfter(1000);
        expect(outbox().map(e => e.id)).toEqual(left);
    });

    test('after a 429, once its wait is over', async () => {
        await climbThenAnswer({ status: 429, headers: { 'Retry-After': '30' } });
        await expectNextSendAfter(30000);
        await expectNextSendAfter(1000);
        expect(outbox()).toEqual([]);
    });

    test('after a refused token, once the page is bound again', async () => {
        await climbThenAnswer({ status: 401 }, { 'GET /wander/api/rugged-pine-42': accountBody() });
        await window.WanderSync.init();
        await flushMicrotasks();
        await expectNextSendAfter(1000);
        expect(outbox()).toEqual([]);
    });
});
