// @vitest-environment node
/**
 * Tests for osrm.js's screeningTableFn under the self-hosted → public fallback:
 * the same latch, but a failure keeps throwing.
 */

import { describe, test, expect, vi } from 'vitest';
import { jsonResponse } from './helpers/fetch-stub.js';
import { installOsrmBackendFetch } from './helpers/osrm-fetch.js';
import { installOsrmFallbackSuite, START, C0 } from './helpers/osrm-fallback-suite.js';

installOsrmFallbackSuite();

// ── screeningTableFn: same fallback, but keeps throwing ─────────────────────

describe('OSRM public fallback — table (screeningTableFn)', () => {
    test('the table helper falls back to public and still throws if both fail', async () => {
        const fetch = installOsrmBackendFetch({
            selfHosted: () => jsonResponse({}, { status: 503 }),
            public: () => jsonResponse({}, { status: 503 }),
        });
        // screenCandidates (screening.js) has no try/catch around tableFn —
        // the catch is one level up in destination-resolve.js — so this must
        // keep rejecting rather than resolving to a swallowed null/[].
        await expect(globalThis.screeningTableFn(START, [C0]))
            .rejects.toThrow('osrm table http 503');
        expect(fetch).toHaveBeenCalledTimes(2);
        expect(globalThis.isSelfHostedDown()).toBe(true);
    });

    test('the table helper falls back to public and resolves if public succeeds', async () => {
        const fetch = installOsrmBackendFetch({
            selfHosted: () => jsonResponse({}, { status: 500 }),
            public: () => jsonResponse({
                code: 'Ok',
                destinations: [{ distance: 0 }, { distance: 5 }],
                distances: [[0, 20]],
            }),
        });
        await expect(globalThis.screeningTableFn(START, [C0]))
            .resolves.toEqual([{ snapM: 5, routeM: 20 }]);
        expect(fetch).toHaveBeenCalledTimes(2);
        expect(globalThis.isSelfHostedDown()).toBe(true);
    });

    test('while latched, the table helper skips self-hosted entirely', async () => {
        vi.useFakeTimers();
        installOsrmBackendFetch({
            selfHosted: () => { throw new Error('down'); },
            public: () => jsonResponse({
                code: 'Ok',
                destinations: [{ distance: 0 }, { distance: 5 }],
                distances: [[0, 20]],
            }),
        });
        await globalThis.screeningTableFn(START, [C0]);
        expect(globalThis.isSelfHostedDown()).toBe(true);

        const fetch = installOsrmBackendFetch({
            public: () => jsonResponse({
                code: 'Ok',
                destinations: [{ distance: 0 }, { distance: 5 }],
                distances: [[0, 20]],
            }),
        });
        const p2 = globalThis.screeningTableFn(START, [C0]);
        await vi.advanceTimersByTimeAsync(globalThis.PUBLIC_MIN_GAP_MS);
        await p2;
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(String(fetch.mock.calls[0][0]).startsWith(globalThis.OSRM_PUBLIC_TABLE)).toBe(true);
    });

    // osrm-routed answers "no path" with HTTP 400 and { code: 'NoTable' }, not
    // a transport failure. Treating that as an outage latches self-hosted down
    // for five minutes and spends a public request on a question the engine
    // already answered.
    test('a 400 NoTable is the engine answering: one fetch, no latch, no public', async () => {
        const fetch = installOsrmBackendFetch({
            selfHosted: () => jsonResponse({ code: 'NoTable' }, { status: 400 }),
        });
        await expect(globalThis.screeningTableFn(START, [C0])).rejects.toThrow(/NoTable/);
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(globalThis.isSelfHostedDown()).toBe(false);
    });
});
