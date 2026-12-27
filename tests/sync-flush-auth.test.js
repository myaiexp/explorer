/**
 * Tests for sync-flush.js auth hard-stop (401/403).
 *
 * Entry-level 4xx (400) still drops the head; 401/403 must keep the durable
 * queue, toast once, and freeze the pump until the device is bound to an
 * account again.
 * Siblings: sync-flush.test.js (enqueue, path encoding) and sync-flush-backoff.test.js.
 */

import { describe, test, expect, vi } from 'vitest';
import {
    installSyncLifecycle, mockFetch, parkRequest, drainFlushPump, setupAccepted, accountBody,
    outbox, createAccountRoutes, sentRequests, sentRoutes,
} from './helpers/sync-harness.js';
import { installToastStubs } from './helpers/toast-stubs.js';

installSyncLifecycle();

describe('auth hard-stop', () => {
    test('401 keeps the outbox head, toasts once, and freezes further flush', async () => {
        await setupAccepted('rugged-pine-42');
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const { errors } = installToastStubs();

        mockFetch({ '*': { status: 401 } });

        window.WanderSync.mutate('visits', 'put', 'uuid-a', { id: 'uuid-a' });
        window.WanderSync.mutate('visits', 'put', 'uuid-b', { id: 'uuid-b' });
        await drainFlushPump();

        // Only the head was attempted; both entries remain queued.
        expect(global.fetch).toHaveBeenCalledTimes(1);
        expect(outbox()).toHaveLength(2);
        expect(errors).toHaveLength(1);
        expect(errors[0]).toMatch(/authorization failed/i);
        expect(warnSpy).toHaveBeenCalled();

        // A later enqueue must not re-arm the pump while auth is still broken.
        window.WanderSync.mutate('visits', 'put', 'uuid-c', { id: 'uuid-c' });
        await drainFlushPump();
        expect(global.fetch).toHaveBeenCalledTimes(1);
        expect(outbox()).toHaveLength(3);
        // Still a single toast — not one per enqueue.
        expect(errors).toHaveLength(1);
    });

    test('403 hard-stops like 401 (keeps queue, no drain)', async () => {
        await setupAccepted('rugged-pine-42');
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        const { errors } = installToastStubs();
        mockFetch({ 'PUT /wander/api/rugged-pine-42/visits/uuid-f': { status: 403 } });
        window.WanderSync.mutate('visits', 'put', 'uuid-f', { id: 'uuid-f' });
        await drainFlushPump();
        expect(outbox()).toHaveLength(1);
        expect(errors).toHaveLength(1);
    });

    test('re-init after 401 resumes the pump and drains the preserved queue', async () => {
        await setupAccepted('rugged-pine-42');
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        installToastStubs();

        mockFetch({
            'PUT /wander/api/rugged-pine-42/visits/uuid-resume': [{ status: 401 }, { status: 204 }],
            'GET /wander/api/rugged-pine-42': accountBody(),
        });

        window.WanderSync.mutate('visits', 'put', 'uuid-resume', { id: 'uuid-resume' });
        await drainFlushPump();
        expect(outbox()).toHaveLength(1);
        expect(sentRequests({ method: 'PUT' })).toHaveLength(1);

        // Rebind: init on accepted consent calls resume() and re-arms flush.
        await window.WanderSync.init();
        await drainFlushPump();
        expect(outbox()).toEqual([]);
        expect(sentRequests({ method: 'PUT' })).toHaveLength(2);
    });

    test('the toast names the way out when the account is gone', async () => {
        await setupAccepted('rugged-pine-42');
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        const { errors } = installToastStubs();
        mockFetch({ 'PUT /wander/api/rugged-pine-42/visits/a': { status: 401 } });
        window.WanderSync.mutate('visits', 'put', 'a', { id: 'a' });
        await drainFlushPump();
        expect(errors[0]).toMatch(/Delete cloud data/);
    });

    test('a new account made after disconnecting is flushed without a reload', async () => {
        await setupAccepted('rugged-pine-42');
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        installToastStubs();
        mockFetch({
            'PUT /wander/api/rugged-pine-42/visits/a': { status: 401 },
            'DELETE /wander/api/rugged-pine-42': { status: 401 },
            ...createAccountRoutes({ username: 'quiet-lake-7', token: 'tok-ql7' }),
            'PUT /wander/api/quiet-lake-7/visits/b': { status: 204 },
        });
        window.WanderSync.mutate('visits', 'put', 'a', { id: 'a' });
        await drainFlushPump();
        await window.WanderSync.deleteAccount();
        await window.WanderSync.accept();
        window.WanderSync.mutate('visits', 'put', 'b', { id: 'b' });
        await drainFlushPump();
        expect(sentRoutes()).toContain('PUT /wander/api/quiet-lake-7/visits/b');
        expect(window.WanderSync.getState().outboxLength).toBe(0);
    });

    test('a 401 that arrives after disconnecting is not reported', async () => {
        await setupAccepted('rugged-pine-42');
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        const { errors } = installToastStubs();
        const { started, release } = parkRequest({ method: 'PUT', routes: { '*': { status: 401 } } });
        window.WanderSync.mutate('visits', 'put', 'a', { id: 'a' });
        await started;
        await window.WanderSync.deleteAccount();
        release({ status: 401 });
        await drainFlushPump();
        expect(errors).toEqual([]);
    });

    test('a late 401 for the old account does not hold up the new account', async () => {
        await setupAccepted('rugged-pine-42');
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        installToastStubs();
        const { started, release } = parkRequest({ method: 'PUT', routes: {
            'DELETE /wander/api/rugged-pine-42': { status: 204 },
            ...createAccountRoutes({ username: 'quiet-lake-7', token: 'tok-ql7' }),
            'PUT /wander/api/quiet-lake-7/visits/b': { status: 204 },
        } });
        window.WanderSync.mutate('visits', 'put', 'a', { id: 'a' });
        await started;
        await window.WanderSync.deleteAccount();
        await window.WanderSync.accept();
        // Queued while the old request is still out, so nothing but its reply can send it.
        window.WanderSync.mutate('visits', 'put', 'b', { id: 'b' });
        await drainFlushPump();
        expect(outbox().map((e) => e.id)).toEqual(['b']);

        release({ status: 401 });
        await drainFlushPump();
        expect(sentRoutes()).toContain('PUT /wander/api/quiet-lake-7/visits/b');
        expect(outbox()).toEqual([]);
    });
});
