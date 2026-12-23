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

/** The Authorization header a request was sent with, or null. */
export function bearerOf(init) {
    return new Headers(init?.headers).get('Authorization');
}

/**
 * Build a mock fetch keyed by "METHOD url" or bare url for GET.
 * Value: body object (status defaults 200) or { status, headers?, ...body }.
 * Special value 'OFFLINE' → network rejection.
 *
 * Like the real API, every account-scoped route answers 401 to a request with
 * no Bearer token, whatever the table says. Only account creation is open. The
 * token's value is not checked here: a test that cares which one is sent
 * asserts it with bearerOf().
 */
export function mockFetch(routes) {
    global.fetch = vi.fn((url, opts = {}) => {
        const method = (opts.method || 'GET').toUpperCase();
        if (url !== '/wander/api/accounts' && !/^Bearer \S+$/.test(bearerOf(opts) ?? '')) {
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

// Drain the async pipeline so assertions run after sync.js has fully settled.
// The flush pump handles one entry per setTimeout(0) "tick" — each successful
// upsert reschedules the next via scheduleFlush(0) — so a fixed handful of awaits
// is fragile: adding an async hop (or draining one more entry) could let a test
// resolve before the flush completes and pass vacuously. Instead we yield a
// generous, bounded number of real-timer macrotask turns; each turn fires one
// pending setTimeout(0) and drains all microtasks around it, advancing the
// reschedule chain by exactly one hop. FLUSH_TURNS is far above any realistic
// chain depth (current max ~2 hops), so the helper stays correct as the pipeline
// grows.
// Safe only under real timers — every caller runs without fake timers (the
// fake-timer tests drive the clock explicitly via advanceTimersByTimeAsync +
// flushMicrotasks). Named for the job (macrotask pump drain), not "promises" —
// classic flushPromises means microtask drainage (audit #5722).
const FLUSH_TURNS = 20;
export async function drainFlushPump() {
    for (let i = 0; i < FLUSH_TURNS; i++) {
        await new Promise(r => setTimeout(r, 0));
    }
}

// Settle one fake-timer flush hop: enqueue → scheduleFlush(0) → setTimeout →
// flushNext → fetch().then. Depth 3 covers the microtask chain from the
// scheduled callback through the fetch resolution into the .then that either
// dequeues or arms the next backoff (audit #5723). One fewer and the first
// fetch may not have fired yet. Not a substitute for drainFlushPump — that
// advances real-timer macrotask reschedules; this only drains microtasks after
// advanceTimersByTimeAsync (or the initial microtask-scheduled flush).
export async function flushMicrotasks(n = 3) {
    for (let i = 0; i < n; i++) await Promise.resolve();
}

// ── Common starting states ───────────────────────────────────────────────────

/** The stored walk_cloud_backup value of a device bound to an account. */
export function acceptedRecord(username, token) {
    return JSON.stringify({ state: 'accepted', username, token });
}

/** A GET /:username body: all four sections, empty unless overridden. */
export function accountBody(sections) {
    return { visits: [], favorites: [], savedLocations: [], history: [], ...sections };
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

export function setupAnonymous() {
    seedSync();
}

/** A bound, already-synced account, with a bare fetch spy for the test to replace. */
export async function setupAccepted(username) {
    await initSync({
        path: '/wander/' + username,
        stored: { walk_cloud_backup: acceptedRecord(username, 'tok-' + username) },
        routes: { ['/wander/api/' + username]: accountBody() },
    });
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
