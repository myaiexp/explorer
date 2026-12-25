// @vitest-environment node
/**
 * osrm.js against nginx's per-visitor request limit on /api/osrm-fi/: a 429 means
 * this page asked too fast, while the server behind it is healthy.
 */
import { describe, test, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { loadScripts } from './helpers/load.js';
import { jsonResponse } from './helpers/fetch-stub.js';
import { echoNearest, installOsrmBackendFetch } from './helpers/osrm-fetch.js';

const NEAREST_SUFFIX = '24,60?number=1';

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

// Self-hosted answers with `selfHostedReplies` in order, the last one repeating; a
// reply is a function of the URL. Public always answers. Returns the time of each
// request, per backend.
function installOsrmReplySequence(selfHostedReplies) {
    const selfHostedAt = [];
    const publicAt = [];
    installOsrmBackendFetch({
        selfHosted: (u) => {
            const reply = selfHostedReplies[Math.min(selfHostedAt.length, selfHostedReplies.length - 1)];
            selfHostedAt.push(Date.now());
            return reply(u);
        },
        public: (u) => {
            publicAt.push(Date.now());
            return echoNearest(u);
        },
    });
    return { selfHostedAt, publicAt };
}

const limited = () => jsonResponse(null, { status: 429 });

async function settle(promise) {
    await vi.runAllTimersAsync();
    return promise;
}

describe('a 429 from self-hosted OSRM', () => {
    test('is retried there after a pause, without declaring the server down', async () => {
        const { selfHostedAt, publicAt } = installOsrmReplySequence([limited, echoNearest]);
        const out = await settle(globalThis.tryNearest(NEAREST_SUFFIX));
        expect(out).toEqual({ lat: 60, lng: 24 });
        expect(selfHostedAt).toHaveLength(2);
        expect(selfHostedAt[1] - selfHostedAt[0]).toBeGreaterThanOrEqual(1000);
        expect(publicAt).toHaveLength(0);
        expect(globalThis.isSelfHostedDown()).toBe(false);
    });

    test('that never clears sends this one request to public, and still does not latch', async () => {
        const { selfHostedAt, publicAt } = installOsrmReplySequence([limited]);
        const out = await settle(globalThis.tryNearest(NEAREST_SUFFIX));
        expect(out).toEqual({ lat: 60, lng: 24 });
        expect(selfHostedAt).toHaveLength(4);
        expect(publicAt).toHaveLength(1);
        expect(globalThis.isSelfHostedDown()).toBe(false);
    });

    test('followed by a real failure latches as usual', async () => {
        const { selfHostedAt, publicAt } = installOsrmReplySequence([
            limited, () => jsonResponse(null, { status: 502 }),
        ]);
        await settle(globalThis.tryNearest(NEAREST_SUFFIX));
        expect(selfHostedAt).toHaveLength(2);
        expect(publicAt).toHaveLength(1);
        expect(globalThis.isSelfHostedDown()).toBe(true);
    });

    test('does not go back to a server another request found down during the pause', async () => {
        const { selfHostedAt, publicAt } = installOsrmReplySequence([
            limited, () => { throw new Error('net down'); },
        ]);
        const waiting = globalThis.tryNearest(NEAREST_SUFFIX);
        await vi.advanceTimersByTimeAsync(100);
        const other = globalThis.tryNearest(NEAREST_SUFFIX);
        await settle(Promise.all([waiting, other]));
        expect(selfHostedAt).toHaveLength(2);
        expect(publicAt).toHaveLength(2);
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
        const { publicAt } = installOsrmReplySequence([bucket]);
        const out = await settle(Promise.all(Array.from({ length: 20 }, () => globalThis.tryNearest(NEAREST_SUFFIX))));
        expect(out).toEqual(Array(20).fill({ lat: 60, lng: 24 }));
        expect(publicAt).toHaveLength(0);
        expect(globalThis.isSelfHostedDown()).toBe(false);
    });
});
