/**
 * Tests for sync-flush.js retrying and draining — DELETE entries, the backoff
 * ladder, FIFO drain, the 'online' recovery and the single-flight guard. Driven
 * through WanderSync as in sync-flush.test.js.
 */

import { describe, test, expect, vi } from 'vitest';
import {
    installSyncLifecycle, mockFetch, drainFlushPump, flushMicrotasks, setupAccepted, OUTBOX_KEY,
    outbox, outboxOf, sentRequests, sentRoutes,
} from './helpers/sync-harness.js';
import { jsonResponse } from './helpers/fetch-stub.js';

installSyncLifecycle();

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

        let callCount = 0;
        global.fetch = vi.fn(() => {
            callCount++;
            if (callCount === 1) {
                return Promise.resolve(jsonResponse({}, { status: 500 }));
            }
            return Promise.resolve(jsonResponse({}, { status: 204 }));
        });

        window.WanderSync.mutate('visits', 'put', 'uuid-1', { id: 'uuid-1' });
        await flushMicrotasks();

        expect(callCount).toBe(1);
        expect(outbox()).toHaveLength(1);

        // BACKOFF_STEPS[0] is exactly 1000ms — retry must NOT fire before then.
        // Mutating the first backoff step (e.g. 1000 → 500) makes this RED.
        await vi.advanceTimersByTimeAsync(999);
        expect(callCount).toBe(1);

        await vi.advanceTimersByTimeAsync(1);
        await flushMicrotasks();

        expect(callCount).toBe(2);
        expect(outbox()).toHaveLength(0);
    });

    // apiFetch rejection (network down, fetchWithTimeout AbortError) must
    // clear _flushing and arm the 1s backoff. If .catch left _flushing true,
    // the timer's flushNext would no-op and freeze the durable queue.
    // net.js exists so a hung request becomes this reject.
    test('fetch AbortError clears _flushing and retries after 1s backoff', async () => {
        vi.useFakeTimers();
        await setupAccepted('rugged-pine-42');

        let callCount = 0;
        global.fetch = vi.fn(() => {
            callCount++;
            if (callCount === 1) {
                return Promise.reject(
                    Object.assign(new Error('The operation was aborted'), { name: 'AbortError' })
                );
            }
            return Promise.resolve(jsonResponse({}, { status: 204 }));
        });

        window.WanderSync.mutate('visits', 'put', 'uuid-1', { id: 'uuid-1' });
        await flushMicrotasks();

        expect(callCount).toBe(1);
        expect(outbox()).toHaveLength(1);

        await vi.advanceTimersByTimeAsync(999);
        expect(callCount).toBe(1);

        await vi.advanceTimersByTimeAsync(1);
        await flushMicrotasks();

        expect(callCount).toBe(2);
        expect(outbox()).toHaveLength(0);
    });

    test('consecutive 5xx escalate the backoff ladder (1000ms → 2000ms), not a constant 1s', async () => {
        vi.useFakeTimers();
        await setupAccepted('rugged-pine-42');

        // Server is persistently down — every attempt 500s.
        let callCount = 0;
        global.fetch = vi.fn(() => {
            callCount++;
            return Promise.resolve(jsonResponse({}, { status: 500 }));
        });

        window.WanderSync.mutate('visits', 'put', 'uuid-1', { id: 'uuid-1' });
        await flushMicrotasks();
        expect(callCount).toBe(1);

        // BACKOFF_STEPS[0] = 1000ms — the second attempt waits exactly that long.
        await vi.advanceTimersByTimeAsync(999);
        expect(callCount).toBe(1);
        await vi.advanceTimersByTimeAsync(1);
        await flushMicrotasks();
        expect(callCount).toBe(2);

        // The second 5xx must ESCALATE to BACKOFF_STEPS[1] = 2000ms. Under the
        // reset bug (_backoffMs zeroed at the top of .then) the ladder stayed at
        // 1000ms, so a third attempt would fire here at +1000ms — assert it does
        // NOT, and only fires at +2000ms.
        await vi.advanceTimersByTimeAsync(1000);
        expect(callCount).toBe(2);   // RED under the bug: would already be 3
        await vi.advanceTimersByTimeAsync(999);
        expect(callCount).toBe(2);
        await vi.advanceTimersByTimeAsync(1);
        await flushMicrotasks();
        expect(callCount).toBe(3);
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
    async function failTwice(thenRespond) {
        vi.useFakeTimers();
        await setupAccepted('rugged-pine-42');
        let calls = 0;
        global.fetch = vi.fn(() => (++calls <= 2
            ? Promise.reject(new TypeError('Failed to fetch'))
            : thenRespond()));

        window.WanderSync.mutate('visits', 'put', 'uuid-1', { id: 'uuid-1' });
        await flushMicrotasks();
        await vi.advanceTimersByTimeAsync(1000);
        await flushMicrotasks();
        expect(global.fetch).toHaveBeenCalledTimes(2);
    }

    test('online event cuts a pending backoff short', async () => {
        await failTwice(() => Promise.resolve(jsonResponse({}, { status: 204 })));

        window.dispatchEvent(new Event('online'));
        await flushMicrotasks();          // the clock has not moved

        expect(global.fetch).toHaveBeenCalledTimes(3);
        expect(sentRoutes()[2]).toBe('PUT /wander/api/rugged-pine-42/visits/uuid-1');
        expect(outbox()).toEqual([]);

        await vi.advanceTimersByTimeAsync(2000);
        await flushMicrotasks();
        expect(global.fetch).toHaveBeenCalledTimes(3);
    });

    test('a failure after reconnecting restarts the ladder and leaves no old timer', async () => {
        await failTwice(() => Promise.reject(new TypeError('Failed to fetch')));

        window.dispatchEvent(new Event('online'));
        await flushMicrotasks();
        expect(global.fetch).toHaveBeenCalledTimes(3);

        // Back to the 1000 ms step, not on to 4000.
        await vi.advanceTimersByTimeAsync(999);
        expect(global.fetch).toHaveBeenCalledTimes(3);
        await vi.advanceTimersByTimeAsync(1);
        await flushMicrotasks();
        expect(global.fetch).toHaveBeenCalledTimes(4);

        // The next wait is 2000 ms. The cancelled timer was due 1000 ms into it, and
        // with the entry still queued it would send a request.
        await vi.advanceTimersByTimeAsync(1999);
        expect(global.fetch).toHaveBeenCalledTimes(4);
        await vi.advanceTimersByTimeAsync(1);
        await flushMicrotasks();
        expect(global.fetch).toHaveBeenCalledTimes(5);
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
        global.fetch = vi.fn(() => new Promise(() => {})); // hangs → flush stays in-flight
        window.WanderSync.mutate('visits', 'put', 'uuid-1', { id: 'uuid-1' });
        window.WanderSync.mutate('visits', 'put', 'uuid-2', { id: 'uuid-2' });
        await drainFlushPump();
        expect(sentRoutes()).toEqual(['PUT /wander/api/rugged-pine-42/visits/uuid-1']);
    });
});
