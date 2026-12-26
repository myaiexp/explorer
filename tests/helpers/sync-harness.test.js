/**
 * Tests for the sync harness's own fetch stubs, readers and page builders. Every
 * sync suite runs on them, so a stub that let a request through without its token,
 * or a reader that dropped or misread one, would turn those suites green for the
 * wrong reason.
 */
import { describe, test, expect, vi } from 'vitest';
import {
    installSyncLifecycle, initSync, mockFetch, okFetch, parkRequest, accountBody, acceptedRecord, OUTBOX_KEY, outboxOf,
    sentRequests, sentRoutes, storedSection, consentRecord, boundPage, linkPage, switchPage,
} from './sync-harness.js';
import { abortError } from './fetch-stub.js';

installSyncLifecycle();

describe('fetch stubs', () => {
    const AUTH = { Authorization: 'Bearer t' };
    const statusOf = async (request) => (await request).status;
    const isPending = (promise) => Promise.race([
        promise.then(() => false), new Promise((resolve) => setTimeout(resolve, 0, true)),
    ]);

    test("mockFetch answers a request no key names from '*', and 404 without one", async () => {
        mockFetch({ 'PUT /a': { status: 409 }, '*': { status: 204 } });
        expect(await statusOf(global.fetch('/a', { method: 'PUT', headers: AUTH }))).toBe(409);
        expect(await statusOf(global.fetch('/a', { headers: AUTH }))).toBe(204);
        mockFetch({});
        expect(await statusOf(global.fetch('/a', { headers: AUTH }))).toBe(404);
    });

    test('mockFetch gives out a list in order and repeats its last reply', async () => {
        mockFetch({ 'PUT /a': [{ status: 500 }, 'OFFLINE', abortError(), { status: 204 }], '*': { status: 409 } });
        const put = () => global.fetch('/a', { method: 'PUT', headers: AUTH });
        expect(await statusOf(put())).toBe(500);
        // Neither another route nor a request with no token uses up a reply.
        expect(await statusOf(global.fetch('/b', { headers: AUTH }))).toBe(409);
        expect(await statusOf(global.fetch('/a', { method: 'PUT' }))).toBe(401);
        await expect(put()).rejects.toThrow('Failed to fetch');
        await expect(put()).rejects.toMatchObject({ name: 'AbortError' });
        expect(await statusOf(put())).toBe(204);
        expect(await statusOf(put())).toBe(204);
    });

    test("mockFetch leaves a 'HANG' request pending", async () => {
        mockFetch({ '*': 'HANG' });
        expect(await isPending(global.fetch('/a', { headers: AUTH }))).toBe(true);
    });

    test('okFetch answers 204 only to a request with a token', async () => {
        okFetch();
        expect(await statusOf(global.fetch('/a', { headers: AUTH }))).toBe(204);
        expect(await statusOf(global.fetch('/a'))).toBe(401);
    });

    test('parkRequest holds the first match until release and routes the rest', async () => {
        const { started, release } = parkRequest({
            method: 'GET', path: '/a', routes: { '/b': { status: 409 }, '*': { status: 500 } },
        });
        expect(await statusOf(global.fetch('/b', { headers: AUTH }))).toBe(409);
        expect(await statusOf(global.fetch('/a', { method: 'PUT', headers: AUTH }))).toBe(500);
        expect(await isPending(started)).toBe(true);

        const held = global.fetch('/a', { headers: AUTH });
        await started;
        expect(await statusOf(global.fetch('/a', { headers: AUTH }))).toBe(500);
        expect(await isPending(held)).toBe(true);

        release({ status: 200, id: 'x' });
        expect(await statusOf(held)).toBe(200);
        expect(await (await held).json()).toEqual({ id: 'x' });
        expect(sentRoutes()).toEqual(['GET /b', 'PUT /a', 'GET /a', 'GET /a']);
    });

    test('parkRequest answers 401 to a match with no token and does not hold it', async () => {
        const { started, release } = parkRequest();
        expect(await statusOf(global.fetch('/a'))).toBe(401);
        expect(await isPending(started)).toBe(true);

        const held = global.fetch('/a', { headers: AUTH });
        release('OFFLINE');
        await expect(held).rejects.toThrow('Failed to fetch');
    });
});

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

    test('linkPage opens the account on an empty device: prompts, then one GET with the link\'s token', async () => {
        const confirm = vi.spyOn(window, 'confirm').mockImplementation(() => {
            expect(localStorage).toHaveLength(0);
            return true;
        });
        await initSync(linkPage());
        expect(confirm).toHaveBeenCalledOnce();
        expect(sentRequests()).toMatchObject([
            { method: 'GET', path: '/wander/api/rugged-pine-42', bearer: 'Bearer tok-rp42' },
        ]);
        expect(consentRecord()).toMatchObject({ username: 'rugged-pine-42', token: 'tok-rp42' });
    });

    test('linkPage puts the prefix on the page path only, not on the API route', () => {
        const page = linkPage({ prefix: '/explorer/' });
        expect(page).toMatchObject({ path: '/explorer/rugged-pine-42', hash: '#t=tok-rp42' });
        expect(Object.keys(page.routes)).toEqual(['/wander/api/rugged-pine-42']);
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
        ['linkPage', linkPage, undefined],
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
        expect(JSON.parse(page.stored.walk_cloud_backup ?? '{}').username).toBe(recordedAccount);
    });
});
