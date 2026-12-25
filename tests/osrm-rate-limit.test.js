// @vitest-environment node
/**
 * osrm.js against nginx's per-visitor request limit on /api/osrm-fi/: a 429 means
 * this page asked too fast, while the server behind it is healthy.
 */
import { describe, test, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { loadScripts } from './helpers/load.js';
import { jsonResponse } from './helpers/fetch-stub.js';
import { echoNearest } from './helpers/osrm-fetch.js';

const VIA = '24,60?number=1';

beforeAll(() => {
    loadScripts('osrm');
});

beforeEach(() => {
    vi.useFakeTimers();
    globalThis.resetOsrmFallbackState();
});

afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
});

// Replies come in order, the last one repeating. A reply is a function of the URL.
function installFetch({ self, pub = echoNearest }) {
    const calls = { self: [], pub: [] };
    vi.stubGlobal('fetch', vi.fn(async (url) => {
        const u = String(url);
        if (!u.startsWith(globalThis.OSRM_FI_NEAREST)) {
            calls.pub.push(Date.now());
            return pub(u);
        }
        const reply = self[Math.min(calls.self.length, self.length - 1)];
        calls.self.push(Date.now());
        return reply(u);
    }));
    return calls;
}

const limited = () => jsonResponse(null, { status: 429 });

async function settle(promise) {
    await vi.runAllTimersAsync();
    return promise;
}

describe('a 429 from self-hosted OSRM', () => {
    test('is retried there after a pause, without declaring the server down', async () => {
        const calls = installFetch({ self: [limited, echoNearest] });
        const out = await settle(globalThis.tryNearest(VIA));
        expect(out).toEqual({ lat: 60, lng: 24 });
        expect(calls.self).toHaveLength(2);
        expect(calls.self[1] - calls.self[0]).toBeGreaterThanOrEqual(1000);
        expect(calls.pub).toHaveLength(0);
        expect(globalThis.isSelfHostedDown()).toBe(false);
    });

    test('that never clears sends this one request to public, and still does not latch', async () => {
        const calls = installFetch({ self: [limited] });
        const out = await settle(globalThis.tryNearest(VIA));
        expect(out).toEqual({ lat: 60, lng: 24 });
        expect(calls.self).toHaveLength(4);
        expect(calls.pub).toHaveLength(1);
        expect(globalThis.isSelfHostedDown()).toBe(false);
    });

    test('followed by a real failure latches as usual', async () => {
        const calls = installFetch({ self: [limited, () => jsonResponse(null, { status: 502 })] });
        await settle(globalThis.tryNearest(VIA));
        expect(calls.self).toHaveLength(2);
        expect(calls.pub).toHaveLength(1);
        expect(globalThis.isSelfHostedDown()).toBe(true);
    });

    test('does not go back to a server another request found down during the pause', async () => {
        const calls = installFetch({ self: [limited, () => { throw new Error('net down'); }] });
        const waiting = globalThis.tryNearest(VIA);
        await vi.advanceTimersByTimeAsync(100);
        const other = globalThis.tryNearest(VIA);
        await settle(Promise.all([waiting, other]));
        expect(calls.self).toHaveLength(2);
        expect(calls.pub).toHaveLength(2);
    });

    // The limit as nginx.conf sets it: 5 requests a second, burst 10.
    test('a burst past the limit is served in full by self-hosted', async () => {
        let excess = 0;
        let last = 0;
        const bucket = (u) => {
            const now = Date.now();
            const next = Math.max(0, excess - (now - last) * 5 / 1000) + (last ? 1 : 0);
            if (next > 10) return limited();
            excess = next;
            last = now;
            return echoNearest(u);
        };
        const calls = installFetch({ self: [bucket] });
        const out = await settle(Promise.all(Array.from({ length: 20 }, () => globalThis.tryNearest(VIA))));
        expect(out).toEqual(Array(20).fill({ lat: 60, lng: 24 }));
        expect(calls.pub).toHaveLength(0);
        expect(globalThis.isSelfHostedDown()).toBe(false);
    });
});
