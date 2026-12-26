// Fetch mock, request constants, query settling and latch lifecycle shared by the
// overpass*.test.ts files that drive src/overpass.ts.

import { vi, expect, beforeEach, afterEach } from 'vitest';
import {
    _resetLatch,
    markLocalDown,
    LOCAL_URL,
    FALLBACK_URL,
    STATUS_URL,
} from '../../src/overpass-target.js';
import type { log } from '../../src/log.js';

export const BBOX = { minLat: 60, minLng: 24, maxLat: 61, maxLng: 25 };
export const QUERY = '[out:json][timeout:15];node(1);out;';

export const okJson = (body: unknown) => new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
});
export const errStatus = (status: number) => new Response(null, { status });

// Force the public fallback: trips the down-latch, so currentTarget() returns
// FALLBACK_URL from the very first attempt.
export function usePublic() {
    markLocalDown();
}

// A queued sequence of responses for one endpoint (the last entry repeats), or
// 'reject' for a connection-level failure on every call.
type Serve = Response[] | 'reject';

// Install a fetch mock that can serve either Overpass target. `local` and
// `fallback` are the per-endpoint queues; /status returns `statusBody` text, or
// throws when `statusThrows`. An unqueued endpoint throws loudly rather than
// silently returning a default, so a test that hits the wrong target fails.
export function installFetch(opts: {
    local?: Serve;
    fallback?: Serve;
    statusBody?: string;
    statusThrows?: boolean;
}) {
    const idx = { local: 0, fallback: 0 };
    const serve = (queue: Serve | undefined, which: 'local' | 'fallback'): Response => {
        if (queue === undefined) throw new Error(`unexpected ${which} overpass request`);
        if (queue === 'reject') throw new Error(`connect ECONNREFUSED (${which})`);
        const r = queue[Math.min(idx[which], queue.length - 1)]!;
        idx[which]++;
        return r;
    };
    // Second param is declared (though unused here) so mock.calls entries are typed
    // [string, RequestInit] — lets assertions read the init arg without unsafe casts.
    const fetchMock = vi.fn(async (url: string, _init: RequestInit) => {
        if (url === STATUS_URL) {
            if (opts.statusThrows) throw new Error('status endpoint down');
            return new Response(opts.statusBody ?? '', { status: 200 });
        }
        if (url === LOCAL_URL) return serve(opts.local, 'local');
        if (url === FALLBACK_URL) return serve(opts.fallback, 'fallback');
        throw new Error(`unexpected fetch url ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
}

export const urlCalls = (m: ReturnType<typeof vi.fn>, url: string = LOCAL_URL): number =>
    m.mock.calls.filter((c) => c[0] === url).length;

// The wait before each retry, in order. `mockedLog` is the suite's vi.mock of
// log.js: the wait shows up only in the overpass_retry line.
export const retryWaits = (mockedLog: typeof log): unknown[] =>
    vi.mocked(mockedLog).mock.calls
        .map(([, fields]) => fields)
        .filter((fields) => fields.event === 'overpass_retry')
        .map((fields) => fields.wait_sec);

// Run a query to its end under fake timers: returns its result, throws its rejection.
// The no-op handler goes on BEFORE the timers run, or a query that fails during
// its back-off reports an unhandled rejection alongside a passing test.
export async function settled<T>(promise: Promise<T>): Promise<T> {
    promise.catch(() => {});
    await vi.runAllTimersAsync();
    return promise;
}

// The Error a query rejects with, once settled. Fails the test if it resolves.
export async function failureOf(promise: Promise<unknown>): Promise<Error> {
    const [outcome] = await settled(Promise.allSettled([promise]));
    if (outcome.status === 'fulfilled') {
        throw new Error(`expected a rejection, but it resolved with ${JSON.stringify(outcome.value)}`);
    }
    expect(outcome.reason).toBeInstanceOf(Error);
    return outcome.reason;
}

// Fake timers skip the retry back-off sleeps, and _resetLatch() keeps the
// module-level latch from leaking between tests.
export function installFetchLifecycle(): void {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.clearAllMocks();
        _resetLatch();
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        vi.useRealTimers();
        _resetLatch();
    });
}
