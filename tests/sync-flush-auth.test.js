/**
 * Tests for sync-flush.js auth hard-stop (401/403) — audit #6223.
 *
 * Entry-level 4xx (400) still drops the head; 401/403 must keep the durable
 * queue, toast once, and freeze the pump until init rebinds and resume()s.
 * Sibling of sync-flush.test.js (enqueue / backoff / drain / path encoding).
 */

import { describe, test, expect, vi } from 'vitest';
import {
    installSyncLifecycle, mockFetch, drainFlushPump, setupAccepted, accountBody,
} from './helpers/sync-harness.js';
import { jsonResponse } from './helpers/fetch-stub.js';
import { installToastStubs } from './helpers/toast-stubs.js';

installSyncLifecycle();

describe('auth hard-stop (audit #6223)', () => {
    test('401 keeps the outbox head, toasts once, and freezes further flush', async () => {
        await setupAccepted('rugged-pine-42');
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const { errors } = installToastStubs();

        let callCount = 0;
        global.fetch = vi.fn(() => {
            callCount++;
            return Promise.resolve(jsonResponse({ error: 'Unauthorized' }, { status: 401 }));
        });

        window.WanderSync.mutate('visits', 'put', 'uuid-a', { id: 'uuid-a' });
        window.WanderSync.mutate('visits', 'put', 'uuid-b', { id: 'uuid-b' });
        await drainFlushPump();

        // Only the head was attempted; both entries remain queued.
        expect(callCount).toBe(1);
        expect(JSON.parse(localStorage.getItem('walk_sync_outbox'))).toHaveLength(2);
        expect(errors).toHaveLength(1);
        expect(errors[0]).toMatch(/authorization failed/i);
        expect(warnSpy).toHaveBeenCalled();

        // A later enqueue must not re-arm the pump while auth is still broken.
        window.WanderSync.mutate('visits', 'put', 'uuid-c', { id: 'uuid-c' });
        await drainFlushPump();
        expect(callCount).toBe(1);
        expect(JSON.parse(localStorage.getItem('walk_sync_outbox'))).toHaveLength(3);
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
        expect(JSON.parse(localStorage.getItem('walk_sync_outbox'))).toHaveLength(1);
        expect(errors).toHaveLength(1);
    });

    test('re-init after 401 resumes the pump and drains the preserved queue', async () => {
        await setupAccepted('rugged-pine-42');
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        installToastStubs();

        let putAttempts = 0;
        global.fetch = vi.fn((url, opts = {}) => {
            const method = (opts.method || 'GET').toUpperCase();
            // First PUT: 401. Re-init GET + resumed PUT: ok.
            if (method === 'PUT') {
                putAttempts++;
                if (putAttempts === 1) {
                    return Promise.resolve(jsonResponse({}, { status: 401 }));
                }
                return Promise.resolve(jsonResponse({}, { status: 204 }));
            }
            return Promise.resolve(jsonResponse(accountBody()));
        });

        window.WanderSync.mutate('visits', 'put', 'uuid-resume', { id: 'uuid-resume' });
        await drainFlushPump();
        expect(JSON.parse(localStorage.getItem('walk_sync_outbox'))).toHaveLength(1);
        expect(putAttempts).toBe(1);

        // Rebind: init on accepted consent calls resume() and re-arms flush.
        await window.WanderSync.init();
        await drainFlushPump();
        expect(JSON.parse(localStorage.getItem('walk_sync_outbox') || '[]')).toEqual([]);
        expect(putAttempts).toBe(2);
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
            'POST /wander/api/accounts': { username: 'quiet-lake-7', token: 'tok-ql7' },
            'POST /wander/api/quiet-lake-7/import': { status: 204 },
            'PUT /wander/api/quiet-lake-7/visits/b': { status: 204 },
        });
        window.WanderSync.mutate('visits', 'put', 'a', { id: 'a' });
        await drainFlushPump();
        await window.WanderSync.deleteAccount();
        await window.WanderSync.accept();
        window.WanderSync.mutate('visits', 'put', 'b', { id: 'b' });
        await drainFlushPump();
        expect(global.fetch.mock.calls.map(([url]) => url)).toContain('/wander/api/quiet-lake-7/visits/b');
        expect(window.WanderSync.getState().outboxLength).toBe(0);
    });

    test('a 401 that arrives after disconnecting is not reported', async () => {
        await setupAccepted('rugged-pine-42');
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        const { errors } = installToastStubs();
        let answerPut;
        global.fetch = vi.fn((url, opts) => (opts.method === 'PUT'
            ? new Promise((resolve) => { answerPut = resolve; })
            : Promise.resolve(jsonResponse({}, { status: 401 }))));
        window.WanderSync.mutate('visits', 'put', 'a', { id: 'a' });
        await drainFlushPump();
        await window.WanderSync.deleteAccount();
        answerPut(jsonResponse({}, { status: 401 }));
        await drainFlushPump();
        expect(errors).toEqual([]);
    });
});
