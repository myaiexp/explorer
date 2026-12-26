// Isolated junctions-cache test bootstrap — temp cache dir, module reset, app fetch, POST and rate-budget helpers.
// Shared by the HTTP suites and the cache store suites. vi.mock stays in the suite file — the overpass
// mock shape differs — and loadServer's pick callback re-imports whichever
// mocked modules that file wants back after the reset.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, vi, type Mock } from 'vitest';

const tmpDirs: string[] = [];

// Every env var these suites write. CACHE_PATH is read once, at cache-store
// import, so a leaked value points the next file at a directory this cleanup
// already deleted. LOGS_TOKEN left set reopens GET /logs for whatever file
// runs next. The tuning vars are the same shape: read once at import.
const ISOLATED_ENV = [
    'LOGS_TOKEN',
    'CACHE_PATH',
    'CACHE_TTL_MS',
    'CACHE_EMPTY_TTL_MS',
    'CACHE_MAX_ENTRIES',
    'CACHE_MAX_POINTS',
    'CACHE_SAVE_DEBOUNCE_MS',
    'HOST',
    'PORT',
] as const;

export function tmpDir(prefix = 'jcache-'): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tmpDirs.push(dir);
    return dir;
}

// Never created here — loadCache treats ENOENT as an empty store.
export function tmpCacheFile(prefix = 'jcache-'): string {
    return join(tmpDir(prefix), 'cache.json');
}

export function cleanupIsolatedState(): void {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.clearAllMocks();
    for (const key of ISOLATED_ENV) delete process.env[key];
    for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
}

// fakeTimers is for the HTTP suites, whose debounced cache save must not touch
// the disk. The cache*.test.ts files leave it off: their persistence tests drive the real
// 200ms debounce, and a beforeEach that installed fake timers would change
// every test that never opted in.
export function installIsolatedLifecycle(options?: { fakeTimers?: boolean }): void {
    if (options?.fakeTimers) {
        beforeEach(() => {
            vi.useFakeTimers();
            vi.clearAllMocks();
        });
    }
    afterEach(() => {
        cleanupIsolatedState();
    });
}

// cache.ts (and cache-store.ts under it) keeps its store on the module and
// reads CACHE_PATH once at import. resetModules is what makes the next import
// a new store; the caller imports after that, so the env is already set.
export async function resetCacheModules<T>(cachePath: string, load: () => Promise<T>): Promise<T> {
    vi.resetModules();
    process.env.CACHE_PATH = cachePath;
    return load();
}

// `env` is what @hono/node-server hands the app: the TCP peer clientIp() reads.
export type AppFetch = (req: Request, env?: unknown) => Promise<Response>;

export async function loadServer<T extends object>(
    pick: () => Promise<T>,
    prefix = 'japp-',
): Promise<T & { fetch: AppFetch }> {
    return resetCacheModules(tmpCacheFile(prefix), async () => {
        const extra = await pick();
        const { createApp } = await import('../../src/app.js');
        const app = createApp();
        return { ...extra, fetch: app.fetch as AppFetch };
    });
}

// hit / miss / coalesced per answered lookup, in order. Read off the mocked log:
// the response never says, because it would tell a stranger who walked where.
export function cacheOutcomes(logMock: Mock): unknown[] {
    return logMock.mock.calls.map(c => c[1]).filter(f => 'cache' in f).map(f => f.cache);
}

export type PostOptions = {
    raw?: string;
    headers?: Record<string, string>;
    client?: string;    // the TCP peer address; absent, every call is one client
};

// One POST shape for every route suite. Path is positional — a default of
// /junctions made the old post-junctions helper accept a pools call that
// forgot its path. raw replaces the body; headers ride on top of content-type.
export async function post(
    fetch: AppFetch,
    path: string,
    body: unknown,
    { raw, headers, client }: PostOptions = {},
): Promise<{ status: number; body: any }> {
    const res = await fetch(new Request('http://localhost' + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: raw ?? JSON.stringify(body),
    }), client === undefined ? undefined : { incoming: { socket: { remoteAddress: client } } });
    return { status: res.status, body: await res.json() };
}

type Reply = { status: number };

// Sends `count` requests one after another and checks the status of each: a budget spent
// by requests that failed for another reason would leave a later 429 proving nothing.
// send gets the request's index.
export async function spendBudget(
    count: number,
    send: (i: number) => Reply | Promise<Reply>,
    expectedStatus: number,
): Promise<void> {
    for (let i = 0; i < count; i++) {
        expect((await send(i)).status, `request ${i + 1} of ${count}`).toBe(expectedStatus);
    }
}

// A route's per-minute budget is exactly `limit`: that many 200s, then a 429. Needs a
// frozen Date (installIsolatedLifecycle's fakeTimers), or a slow run earns a token back.
export async function expectBudget(
    limit: number,
    send: (i: number) => Reply | Promise<Reply>,
): Promise<void> {
    await spendBudget(limit, send, 200);
    expect((await send(limit)).status, `request ${limit + 1}, past the budget`).toBe(429);
}
