/**
 * The cloud-backup suites' fetch stubs: a route table that enforces the Bearer
 * token, and the variants built on it. Re-exported by sync-harness.js, where the
 * suites import from.
 */

import { vi } from 'vitest';
import { jsonResponse } from './fetch-stub.js';
import { bearerOf } from './sync-readers.js';

const ACCOUNTS_URL = '/wander/api/accounts';

const methodOf = (opts) => (opts.method || 'GET').toUpperCase();

// Like the real API: every account-scoped route needs a token, and only account
// creation is open.
const lacksToken = (url, opts) => (
    url !== ACCOUNTS_URL && !/^Bearer \S+$/.test(bearerOf(opts) ?? ''));

// The fetch result for one reply; an absent one is a 404.
function answerWith(reply = { status: 404 }) {
    if (reply === 'OFFLINE') return Promise.reject(new TypeError('Failed to fetch'));
    if (reply === 'HANG') return new Promise(() => {});
    if (reply instanceof Error) return Promise.reject(reply);
    const { status = 200, headers = {}, ...body } = reply;
    return Promise.resolve(jsonResponse(body, { status, headers }));
}

/**
 * Build a mock fetch keyed by "METHOD url" or bare url for any method. The key
 * '*' answers every request no other key names; without it those get a 404.
 * Value: one reply, or a list of them given out in order, the last one repeating.
 * A reply is a body object (status defaults 200) or { status, headers?, ...body };
 * 'OFFLINE' → network rejection; an Error, such as abortError() → rejection with it;
 * 'HANG' → never settles.
 *
 * Every account-scoped request with no Bearer token is answered 401, whatever the
 * table says, and takes no reply from a list. The token's value is not checked here:
 * a test that cares which one is sent asserts it with sentRequests().
 */
export function mockFetch(routes) {
    const given = new Map(); // list → how many of its replies have been given out
    const nextReply = (value) => {
        if (!Array.isArray(value)) return value;
        const index = given.get(value) ?? 0;
        given.set(value, index + 1);
        return value[Math.min(index, value.length - 1)];
    };
    global.fetch = vi.fn((url, opts = {}) => {
        if (lacksToken(url, opts)) return answerWith({ error: 'Unauthorized', status: 401 });
        return answerWith(nextReply(routes[methodOf(opts) + ' ' + url] ?? routes[url] ?? routes['*']));
    });
}

export function mockFetchOffline() {
    global.fetch = vi.fn(() => Promise.reject(new TypeError('Failed to fetch')));
}

/** Every request with a token succeeds with an empty 204. */
export function okFetch() {
    mockFetch({ '*': { status: 204 } });
}

/**
 * Hold one request open while the test changes something else. The first request
 * that matches `method` and `path` (leave either out to match any) stays pending;
 * every other one, a later match included, is answered from `routes`, mockFetch's
 * table, which by default answers 204.
 *
 * Returns { started, release }: `started` resolves once the request has been sent,
 * and release(reply) answers it with one mockFetch reply, 204 by default. A
 * match with no Bearer token gets mockFetch's 401 and is not held, so `started`
 * stays pending.
 */
export function parkRequest({ method, path, routes = { '*': { status: 204 } } } = {}) {
    const request = Promise.withResolvers();
    const reply = Promise.withResolvers();
    let parked = false;
    mockFetch(routes);
    const routed = global.fetch;
    global.fetch = vi.fn((url, opts = {}) => {
        const matches = (method === undefined || methodOf(opts) === method)
            && (path === undefined || url === path);
        if (parked || !matches || lacksToken(url, opts)) return routed(url, opts);
        parked = true;
        request.resolve();
        return reply.promise;
    });
    return {
        started: request.promise,
        release: (answer = { status: 204 }) => reply.resolve(answerWith(answer)),
    };
}

/**
 * The mockFetch entries accept() needs: create the account, then import this
 * device's rows. Pass a reply to make that request fail: a config such as
 * { status: 413 }, or 'OFFLINE'.
 */
export function createAccountRoutes({
    username = 'rugged-pine-42',
    token = 'tok-rp42',
    createReply = { username, token },
    importReply = { status: 204 },
} = {}) {
    return {
        ['POST ' + ACCOUNTS_URL]: createReply,
        [`POST /wander/api/${username}/import`]: importReply,
    };
}
