/**
 * Tests for the sync harness's own readers and page builders. Every sync suite
 * asserts through them, so a reader that dropped or misread a request would turn
 * those suites green for the wrong reason.
 */
import { describe, test, expect, vi } from 'vitest';
import {
    installSyncLifecycle, initSync, mockFetch, accountBody, acceptedRecord, OUTBOX_KEY, outboxOf,
    sentRequests, sentRoutes, storedSection, consentRecord, boundPage, switchPage,
} from './sync-harness.js';

installSyncLifecycle();

describe('request readers', () => {
    test('sentRequests decodes each call, oldest first', () => {
        mockFetch({});
        global.fetch('/a');
        global.fetch('/b', { method: 'put', headers: { Authorization: 'Bearer t' }, body: '{"id":"x"}' });
        expect(sentRequests()).toEqual([
            { method: 'GET', path: '/a', bearer: null, body: undefined },
            { method: 'PUT', path: '/b', bearer: 'Bearer t', body: { id: 'x' } },
        ]);
    });

    test('a method filter keeps only that method, a default GET included', () => {
        mockFetch({});
        global.fetch('/a');
        global.fetch('/b', { method: 'DELETE' });
        expect(sentRequests({ method: 'GET' }).map((r) => r.path)).toEqual(['/a']);
        expect(sentRoutes({ method: 'DELETE' })).toEqual(['DELETE /b']);
    });

    test('sentRoutes spells a request as the mockFetch key that answers it', () => {
        mockFetch({});
        global.fetch('/a');
        global.fetch('/b/c%2Fd', { method: 'PUT' });
        expect(sentRoutes()).toEqual(['GET /a', 'PUT /b/c%2Fd']);
    });
});

describe('storage readers', () => {
    test('an absent section is [] and an absent consent record is null', () => {
        expect(storedSection('walk_visits')).toEqual([]);
        expect(consentRecord()).toBeNull();
    });

    test('stored values are parsed', () => {
        localStorage.setItem('walk_visits', '[{"id":"x"}]');
        localStorage.setItem('walk_cloud_backup', acceptedRecord('quiet-lake-7', 'tok-ql7'));
        expect(storedSection('walk_visits')).toEqual([{ id: 'x' }]);
        expect(consentRecord()).toEqual({ state: 'accepted', username: 'quiet-lake-7', token: 'tok-ql7' });
    });
});

describe('page builders', () => {
    test('boundPage reloads the bound account: one GET with its token, no prompt', async () => {
        const confirm = vi.spyOn(window, 'confirm');
        await initSync(boundPage());
        expect(confirm).not.toHaveBeenCalled();
        expect(sentRequests()).toEqual([{
            method: 'GET', path: '/wander/api/rugged-pine-42', bearer: 'Bearer tok-rp42', body: undefined,
        }]);
        expect(window.WanderSync.getState()).toMatchObject({ state: 'accepted', username: 'rugged-pine-42' });
    });

    test('switchPage opens a second account on a bound device that has local rows', async () => {
        const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
        await initSync(switchPage());
        expect(confirm.mock.calls[0][0]).toContain('Switching to account mossy-fern-7 from rugged-pine-42');
        expect(storedSection('walk_visits')).toEqual([{ id: 'local-v' }]);
        expect(storedSection('walk_history')).toEqual([{ id: 'local-h' }]);
        expect(consentRecord()).toMatchObject({ username: 'rugged-pine-42', token: 'tok-rp42' });
    });

    test.each([
        ['boundPage', boundPage, 'quiet-lake-7'],
        ['switchPage', switchPage, 'rugged-pine-42'],
    ])('%s takes another account, extra storage and the GET reply', (_name, build, recordedAccount) => {
        const queue = outboxOf(['visits', 'delete', 'x']);
        const reply = accountBody({ visits: [{ id: 'v' }] });
        const page = build({
            account: { username: 'quiet-lake-7', token: 'tok-ql7' }, stored: { [OUTBOX_KEY]: queue }, reply,
        });
        expect(page.path).toBe('/wander/quiet-lake-7');
        expect(page.routes).toEqual({ '/wander/api/quiet-lake-7': reply });
        expect(page.stored[OUTBOX_KEY]).toBe(queue);
        expect(JSON.parse(page.stored.walk_cloud_backup).username).toBe(recordedAccount);
    });
});
