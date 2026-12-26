/**
 * Tests for sync-flush.js — the single-flight backoff pump, driven over the
 * real sync-outbox.js queue.
 *
 * The worker has no public surface of its own (sync.js builds it and injects an
 * authenticated apiFetch + getUsername), so it is driven here through
 * WanderSync.mutate / init / _outbox. The assertions cover the pump together
 * with the outbox it drains: queue persistence, resume on startup, HTTP-status
 * handling and request paths. Backoff, drain order and the single-flight guard are
 * in sync-flush-backoff.test.js; consent/URL state lives in sync.test.js.
 */

import { describe, test, expect, vi } from 'vitest';
import {
    installSyncLifecycle, mockFetch, mockFetchOffline, okFetch, drainFlushPump, flushMicrotasks,
    setupAccepted, initSync, acceptedRecord, OUTBOX_KEY, outbox, outboxOf, sentRequests,
    sentRoutes,
} from './helpers/sync-harness.js';

installSyncLifecycle();

// ── outbox resume on startup ──────────────────────────────────────────
// A mutation persisted to the durable outbox but not drained before the tab
// closed (queued offline, app closed; or a request mid-backoff) is otherwise only
// pumped by a fresh enqueue() or the window 'online' event — neither fires on a
// normal reload while already online. So init() must start the pump once it
// settles on an accepted account, draining a queue that survived the restart
// without waiting for the user to mutate again. Before the fix nothing did this,
// so the last session's queued walks silently never reached the cloud backup.

describe('outbox resume on startup', () => {
    test('init drains a persisted outbox for an accepted account with no further mutate', async () => {
        // Case 1: accepted flag, no URL segment (reopen at the base URL). The
        // stranded entry was written last session and must PUT on this load.
        await initSync({
            stored: {
                walk_cloud_backup: acceptedRecord('rugged-pine-42', 'tok-rp42'),
                [OUTBOX_KEY]: outboxOf(['visits', 'put', 'uuid-stranded', { id: 'uuid-stranded' }]),
            },
            routes: { 'PUT /wander/api/rugged-pine-42/visits/uuid-stranded': { status: 204 } },
        });
        await drainFlushPump();
        expect(sentRoutes()).toEqual(['PUT /wander/api/rugged-pine-42/visits/uuid-stranded']);
        expect(outbox()).toEqual([]);
    });

    test('a queued row holding text the server cannot store is repaired and sent', async () => {
        await initSync({
            stored: {
                walk_cloud_backup: acceptedRecord('rugged-pine-42', 'tok-rp42'),
                [OUTBOX_KEY]: outboxOf(['history', 'put', 'h1', { id: 'h1', destName: 'a\0b' }]),
            },
            routes: { 'PUT /wander/api/rugged-pine-42/history/h1': { status: 204 } },
        });
        await drainFlushPump();
        const [put] = sentRequests({ method: 'PUT' });
        expect(put.body).toEqual({ id: 'h1', destName: 'ab' });
        expect(outbox()).toEqual([]);
    });

    test('init does NOT flush a stray outbox when not accepted (anonymous)', async () => {
        const fetchSpy = vi.fn();
        global.fetch = fetchSpy;
        await initSync({
            stored: {
                [OUTBOX_KEY]: outboxOf(['visits', 'put', 'uuid-x', { id: 'uuid-x' }]),
            },
        });
        await drainFlushPump();
        expect(fetchSpy).not.toHaveBeenCalled();
        expect(outbox()).toHaveLength(1);
    });
});

// ── enqueue → flush ───────────────────────────────────────────────────────────

describe('outbox enqueue and per-status handling', () => {
    test('enqueues PUT when accepted and clears outbox on 204', async () => {
        await setupAccepted('rugged-pine-42');
        mockFetch({ 'PUT /wander/api/rugged-pine-42/visits/uuid-1': { status: 204 } });
        window.WanderSync.mutate('visits', 'put', 'uuid-1', { id: 'uuid-1' });
        await drainFlushPump();
        // An empty outbox alone would also follow from a dropped or never-queued entry.
        expect(sentRoutes()).toEqual(['PUT /wander/api/rugged-pine-42/visits/uuid-1']);
        expect(outbox()).toEqual([]);
    });

    test('outbox persists to localStorage before flush resolves', async () => {
        await setupAccepted('rugged-pine-42');
        mockFetchOffline();
        window.WanderSync.mutate('visits', 'put', 'uuid-1', { id: 'uuid-1' });
        // Synchronous check — outbox is written before async flush fires
        expect(outbox()).toHaveLength(1);
    });

    test('does not schedule flush when the outbox write returns false', async () => {
        // Hard-quota: writeStoredArray already toasted; enqueue must not arm the
        // pump for an entry the queue never accepted. An older entry is queued so
        // that a pump started anyway has something to send; on an empty queue it
        // would make no request and look the same as no pump.
        await setupAccepted('rugged-pine-42');
        localStorage.setItem(OUTBOX_KEY, outboxOf(['visits', 'put', 'uuid-older', { id: 'uuid-older' }]));
        const realWrite = globalThis.writeStoredArray;
        globalThis.writeStoredArray = (key, arr) => {
            if (key === OUTBOX_KEY) return false;
            return realWrite(key, arr);
        };
        try {
            const fetchSpy = vi.fn();
            global.fetch = fetchSpy;

            window.WanderSync.mutate('visits', 'put', 'uuid-1', { id: 'uuid-1' });
            await drainFlushPump();

            expect(fetchSpy).not.toHaveBeenCalled();
            // Prior durable state is unchanged — the failed write left nothing new.
            expect(outbox().map((e) => e.id)).toEqual(['uuid-older']);
        } finally {
            // Direct assignment (not a vi.spy) — restore so later tests don't
            // inherit a permanently-failing outbox writer.
            globalThis.writeStoredArray = realWrite;
        }
    });

    // HTTP 204, then the queue removal can't be written: the processed entry is still
    // on disk. Back off (nextBackoff from 0 → 1000ms) rather than
    // scheduleFlush(0) — a tight retry would re-PUT the same entry forever
    // until the tab OOMs.
    test('successful 204 then failed outbox removal backs off instead of tight-looping', async () => {
        vi.useFakeTimers();
        await setupAccepted('rugged-pine-42');

        const realWrite = globalThis.writeStoredArray;
        globalThis.writeStoredArray = (key, arr) => {
            if (key === OUTBOX_KEY) {
                const current = outbox();
                if (arr.length < current.length) return false;
            }
            return realWrite(key, arr);
        };
        try {
            okFetch();

            window.WanderSync.mutate('visits', 'put', 'uuid-1', { id: 'uuid-1' });
            await flushMicrotasks();

            expect(global.fetch).toHaveBeenCalledTimes(1);
            expect(outbox()).toHaveLength(1);

            // scheduleFlush(0) after the failed removal would have already fired a
            // second PUT during flushMicrotasks. The pump must wait for the
            // first backoff step instead.
            await vi.advanceTimersByTimeAsync(999);
            expect(global.fetch).toHaveBeenCalledTimes(1);

            await vi.advanceTimersByTimeAsync(1);
            await flushMicrotasks();

            expect(global.fetch).toHaveBeenCalledTimes(2);
            expect(outbox()).toHaveLength(1);
        } finally {
            globalThis.writeStoredArray = realWrite;
        }
    });

    test('drops entry on entry-level 4xx (400, not 429) and warns', async () => {
        await setupAccepted('rugged-pine-42');
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
        mockFetch({ 'PUT /wander/api/rugged-pine-42/visits/uuid-bad': { status: 400 } });
        window.WanderSync.mutate('visits', 'put', 'uuid-bad', { id: 'uuid-bad' });
        await drainFlushPump();
        expect(sentRoutes()).toEqual(['PUT /wander/api/rugged-pine-42/visits/uuid-bad']);
        expect(outbox()).toHaveLength(0);
        // The status too: mockFetch answers an unlisted route 404, which also drops.
        expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('400'), expect.anything());
    });
});

// ── request-path encoding ─────────────────────────────────────────────
// An outbox entry's id is not always one we minted. Import replaces an unsafe id
// (visit-shape.js idOrNull), but a queued entry's id is not checked again before
// it is sent, and deleting a saved location that has no id queues its address,
// free text, as the id. In a concatenated path the browser would resolve '/../'
// BEFORE the request goes out, and the authenticated write would land on a
// different endpoint. apiFetch takes segments and encodes each.

describe('request path encoding', () => {
    test('a traversal-shaped outbox id cannot redirect the authenticated write', async () => {
        await setupAccepted('rugged-pine-42');
        // Unencoded: /wander/api/rugged-pine-42/visits/../../accounts
        // → normalized by fetch to /wander/api/accounts, with the Bearer token.
        localStorage.setItem(OUTBOX_KEY, outboxOf(['visits', 'put', '../../accounts', { id: 'x' }]));
        okFetch();
        window.dispatchEvent(new Event('online'));
        await drainFlushPump();

        const url = sentRequests()[0].path;
        expect(url).toBe('/wander/api/rugged-pine-42/visits/..%2F..%2Faccounts');
        // The decisive property: whatever it targets, it stays under the section.
        expect(new URL(url, 'https://mase.fi').pathname)
            .toBe('/wander/api/rugged-pine-42/visits/..%2F..%2Faccounts');
    });

    test('section and username segments are encoded too', async () => {
        await setupAccepted('rugged-pine-42');
        localStorage.setItem(OUTBOX_KEY, outboxOf(['visits/../favorites', 'delete', 'uuid-1']));
        okFetch();
        window.dispatchEvent(new Event('online'));
        await drainFlushPump();
        expect(sentRequests()[0].path)
            .toBe('/wander/api/rugged-pine-42/visits%2F..%2Ffavorites/uuid-1');
    });

    test('ordinary uuids and usernames are untouched by the encoding', async () => {
        await setupAccepted('rugged-pine-42');
        mockFetch({ 'PUT /wander/api/rugged-pine-42/visits/uuid-plain': { status: 204 } });
        window.WanderSync.mutate('visits', 'put', 'uuid-plain', { id: 'uuid-plain' });
        await drainFlushPump();
        expect(sentRequests()[0].path).toBe('/wander/api/rugged-pine-42/visits/uuid-plain');
    });
});
