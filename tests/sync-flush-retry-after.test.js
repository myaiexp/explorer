/**
 * Tests for how long sync-flush.js waits after a 429 — the Retry-After header,
 * its 5 s default, and header values that must not turn into an instant retry.
 *
 * Every case answers 429 once and 204 after, then pins the retry from both sides:
 * nothing 1 ms before the expected delay, exactly one more request at it.
 */
import { describe, test, expect, vi } from 'vitest';
import { installSyncLifecycle, flushMicrotasks, setupAccepted } from './helpers/sync-harness.js';
import { jsonResponse } from './helpers/fetch-stub.js';

installSyncLifecycle();

const outbox = () => JSON.parse(localStorage.getItem('walk_sync_outbox') || '[]');

async function expectRetryAfter(headers, delayMs) {
    vi.useFakeTimers();
    await setupAccepted('rugged-pine-42');
    global.fetch = vi.fn()
        .mockResolvedValueOnce(jsonResponse({}, { status: 429, headers }))
        .mockResolvedValue(jsonResponse({}, { status: 204 }));

    window.WanderSync.mutate('visits', 'put', 'uuid-1', { id: 'uuid-1' });
    await flushMicrotasks();
    expect(global.fetch).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(delayMs - 1);
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(outbox()).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1);
    await flushMicrotasks();
    expect(global.fetch).toHaveBeenCalledTimes(2);
    expect(outbox()).toHaveLength(0);
}

describe('429 retry delay', () => {
    test('waits the number of seconds in Retry-After', () =>
        expectRetryAfter({ 'Retry-After': '10' }, 10000));

    test('waits 5 s when the header is missing', () =>
        expectRetryAfter({}, 5000));

    test.each([
        ['an HTTP-date', 'Wed, 21 Oct 2026 07:28:00 GMT'],
        ['zero', '0'],
        ['a negative number', '-3'],
    ])('waits 5 s when the header is %s', (_name, value) =>
        expectRetryAfter({ 'Retry-After': value }, 5000));

    // setTimeout fires at once for a delay past 2^31-1 ms.
    test('waits at most an hour', () =>
        expectRetryAfter({ 'Retry-After': '99999999' }, 3600000));
});
