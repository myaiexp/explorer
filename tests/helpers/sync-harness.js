/**
 * Shared bootstrap for the cloud-backup test files — sync.test.js (consent/URL
 * state machine), sync-flush.test.js (durable outbox + backoff pump), and
 * sync-sections.test.js (merge/normalize/wipe of the four synced sections).
 *
 * The sync source modules are non-module IIFEs that register globals, so every
 * suite that drives WanderSync needs the same realm setup: run the scripts in
 * the jsdom global context, seed location + localStorage, stub fetch. That setup
 * lives here so each suite's bootstrap is `installSyncLifecycle()` plus whatever
 * it actually asserts.
 */

import { beforeEach, afterEach, vi } from 'vitest';
import { loadScripts } from './load.js';
import { jsonResponse } from './fetch-stub.js';
import { bearerOf } from './sync-readers.js';

export * from './sync-readers.js';

// storage.js owns the walk_* key strings and readStoredArray that
// sync-sections.js resolves off globalThis at call time; net.js registers
// globalThis.fetchWithTimeout, which sync.js's apiFetch calls. Both are
// load-once collaborators (constant values / registrations), evaluated here
// exactly once before any loadSync() call runs the sync trio's IIFEs.
loadScripts('storage', 'net');

// ── Loading the sync scripts ─────────────────────────────────────────────────

/**
 * Retire the currently-loaded WanderSync instance, if any.
 *
 * sync.js binds a window 'online' listener and owns a flush worker with its own
 * backoff timer. Both outlive the instance unless explicitly detached, and every
 * instance reads and shifts the SAME walk_sync_outbox localStorage key — so
 * without this, a file that calls loadSync() ~90 times ends with ~90 live workers
 * flushing one shared queue to their own stale usernames (audit #5399).
 */
export function destroySync() {
    if (window.WanderSync && typeof window.WanderSync._destroy === 'function') {
        window.WanderSync._destroy();
    }
}

/**
 * Execute the sync IIFEs in the jsdom global scope, replacing any previous
 * instance. Order matches index.html: the flush worker, section helpers, init
 * state machine and account creation register their globals before sync.js's
 * IIFE consumes them (SCRIPT_DEPS' 'sync' edge encodes that order).
 */
export function loadSync() {
    destroySync();
    delete window.WanderSync;
    loadScripts('sync');
}

/** Register the per-test lifecycle every sync suite shares. */
export function installSyncLifecycle() {
    beforeEach(() => {
        localStorage.clear();
        vi.restoreAllMocks();
        delete window.WanderSyncUI;
        setLocation('/wander/');
        loadSync();
    });

    afterEach(() => {
        // Retire the last instance too, so a backoff timer armed by the final test
        // can't fire into the next file's realm.
        destroySync();
        vi.clearAllTimers();
        vi.useRealTimers();
    });
}

// ── Environment seeding ──────────────────────────────────────────────────────

export function setLocation(pathname, hash) {
    Object.defineProperty(window, 'location', {
        value: { pathname, hash: hash || '', origin: 'https://mase.fi', assign: vi.fn() },
        writable: true,
        configurable: true,
    });
}

export function setLocalStorage(obj) {
    localStorage.clear();
    Object.entries(obj).forEach(([k, v]) => localStorage.setItem(k, v));
}

// ── fetch stubs ──────────────────────────────────────────────────────────────

const ACCOUNTS_URL = '/wander/api/accounts';

/**
 * Build a mock fetch keyed by "METHOD url" or bare url for GET.
 * Value: body object (status defaults 200) or { status, headers?, ...body }.
 * Special value 'OFFLINE' → network rejection.
 *
 * Like the real API, every account-scoped route answers 401 to a request with
 * no Bearer token, whatever the table says. Only account creation is open. The
 * token's value is not checked here: a test that cares which one is sent
 * asserts it with sentRequests().
 */
export function mockFetch(routes) {
    global.fetch = vi.fn((url, opts = {}) => {
        const method = (opts.method || 'GET').toUpperCase();
        if (url !== ACCOUNTS_URL && !/^Bearer \S+$/.test(bearerOf(opts) ?? '')) {
            return Promise.resolve(jsonResponse({ error: 'Unauthorized' }, { status: 401 }));
        }
        const keyed = method + ' ' + url;
        let config = routes[keyed] ?? routes[url];

        if (config === 'OFFLINE') {
            return Promise.reject(new TypeError('Failed to fetch'));
        }
        if (config === undefined) {
            return Promise.resolve(jsonResponse({}, { status: 404 }));
        }

        const { status = 200, headers = {}, ...body } = config;
        return Promise.resolve(jsonResponse(body, { status, headers }));
    });
}

export function mockFetchOffline() {
    global.fetch = vi.fn(() => Promise.reject(new TypeError('Failed to fetch')));
}

// ── Draining ─────────────────────────────────────────────────────────────────

// Real-timer tests: let the flush pump run until it has nothing left to do now.
// The pump sends one entry at a time, but scheduleFlush(0) queues the next send as
// a microtask, so one macrotask turn runs the whole chain: every queued entry, its
// (stubbed, already-resolved) reply and the reschedule after it. The number of turns
// is therefore not a number of entries. The extra turns are margin for a stub or a
// pipeline step that itself waits for a macrotask. A backoff or Retry-After wait is a
// real setTimeout of a second or more and does not elapse here.
// Under fake timers this never returns: drive the clock with
// advanceTimersByTimeAsync and use flushMicrotasks.
const FLUSH_TURNS = 20;
export async function drainFlushPump() {
    for (let i = 0; i < FLUSH_TURNS; i++) {
        await new Promise(r => setTimeout(r, 0));
    }
}

// Fake-timer tests: run the attempt that is due now and stop before the next timer.
// Advances n microtasks and never the clock. The default covers one attempt whose
// reply is already resolved: flushNext sends the request, then the reply's handler
// removes the entry or arms the backoff timer. It is not a drain: with more entries
// queued it can stop partway through them. Use drainFlushPump for that.
export async function flushMicrotasks(n = 3) {
    for (let i = 0; i < n; i++) await Promise.resolve();
}

// ── Common starting states ───────────────────────────────────────────────────

/** The account a test device is bound to, and the one a link switches it to. */
export const ACCOUNT = { username: 'rugged-pine-42', token: 'tok-rp42' };
export const OTHER_ACCOUNT = { username: 'mossy-fern-7', token: 'tok-mf7' };

/** The stored walk_cloud_backup value of a device bound to an account. */
export function acceptedRecord(username, token) {
    return JSON.stringify({ state: 'accepted', username, token });
}

/**
 * The stored walk_sync_outbox value holding these mutations, each written as
 * WanderSync.mutate's arguments: outboxOf(['visits', 'put', 'x', { id: 'x' }]).
 * Entries carry a queue id, as append() stores them. A test about an entry from
 * before queue ids existed writes the raw string itself.
 */
export function outboxOf(...mutations) {
    return JSON.stringify(mutations.map(([section, op, id, data]) => (
        { queueId: crypto.randomUUID(), section, op, id, data })));
}

/** A GET /:username body: all four sections, empty unless overridden. */
export function accountBody(sections) {
    return { visits: [], favorites: [], savedLocations: [], history: [], ...sections };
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

/**
 * Put the page where a load would find it, then load the sync scripts — init()
 * not yet called. Call this directly when a spy or a storage fault has to go in
 * between the two; otherwise use initSync.
 *
 * `stored` holds raw localStorage strings and replaces everything there.
 * `routes` is mockFetch's table; leave it out to keep the fetch already installed.
 */
export function seedSync({ path = '/wander/', hash, stored = {}, routes } = {}) {
    setLocation(path, hash);
    setLocalStorage(stored);
    if (routes) mockFetch(routes);
    loadSync();
}

/** One page load: seedSync, then init(). Settles as init() does. */
export async function initSync(page) {
    seedSync(page);
    return window.WanderSync.init();
}

/**
 * The initSync/seedSync page of a bound device reloading its own account (init
 * Case 2). `stored` adds to the consent record; `reply` is what the account's GET
 * answers — an accountBody, { status: 500 } or 'OFFLINE'. For a test with its own
 * fetch, spread the page and set `routes: undefined`.
 */
export function boundPage({ account = ACCOUNT, stored, reply = accountBody() } = {}) {
    return {
        path: '/wander/' + account.username,
        stored: { walk_cloud_backup: acceptedRecord(account.username, account.token), ...stored },
        routes: { ['/wander/api/' + account.username]: reply },
    };
}

/**
 * The page of a link to a second account, opened on a device bound to ACCOUNT that
 * holds a visit and a history row (init Case 4/5). It prompts, so the test decides
 * what window.confirm answers. Arguments as for boundPage; `account` is the link's.
 */
export function switchPage({ account = OTHER_ACCOUNT, stored, reply } = {}) {
    return {
        ...boundPage({ account, reply }),
        hash: '#t=' + account.token,
        stored: {
            walk_cloud_backup: acceptedRecord(ACCOUNT.username, ACCOUNT.token),
            walk_visits: JSON.stringify([{ id: 'local-v' }]),
            walk_history: JSON.stringify([{ id: 'local-h' }]),
            ...stored,
        },
    };
}

export function setupAnonymous() {
    seedSync();
}

/** A bound, already-synced account, with a bare fetch spy for the test to replace. */
export async function setupAccepted(username) {
    await initSync(boundPage({ account: { username, token: 'tok-' + username } }));
    global.fetch = vi.fn();
}

// ── Server row fixtures ──────────────────────────────────────────────────────

/**
 * A server visits/history row in the shape GET /:username really emits.
 *
 * validate-rows.ts guarantees finite in-range start/dest coords, a non-negative
 * distance and an ISO date on every stored trip row, and sync-sections.js gates
 * every synced-down row through visit-shape.js's normalizeVisit on exactly those
 * (#2735) — so a fixture missing them is a row the API could not have stored,
 * and it is dropped on the way in rather than merged. Build server trip rows
 * here; overrides carry whatever field the test is actually about.
 */
export function serverTrip(over) {
    return {
        id: '1',
        date: '2024-06-01T00:00:00Z',
        startLat: 62.0,
        startLng: 25.0,
        destLat: 62.01,
        destLng: 25.01,
        distance: 1.5,
        routeCoords: null,
        returnRouteCoords: null,
        ...over,
    };
}
