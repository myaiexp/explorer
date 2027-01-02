// @vitest-environment node
/**
 * Tests for osrm.js telling an OSRM business code (the engine answering) from an
 * outage that latches self-hosted down.
 */

import { describe, test, expect } from 'vitest';
import { jsonResponse } from './helpers/fetch-stub.js';
import { echoRoute, installOsrmBackendFetch } from './helpers/osrm-fetch.js';
import { installOsrmFallbackSuite, ROUTE_SUFFIX, NEAREST_SUFFIX } from './helpers/osrm-fallback-suite.js';

installOsrmFallbackSuite();

describe('OSRM business codes are not an outage', () => {
    test('a 400 NoRoute returns null, does not latch, and never asks public', async () => {
        const fetch = installOsrmBackendFetch({
            selfHosted: () => jsonResponse({ code: 'NoRoute', routes: [] }, { status: 400 }),
        });
        await expect(globalThis.tryRoute(ROUTE_SUFFIX)).resolves.toBeNull();
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(globalThis.isSelfHostedDown()).toBe(false);
    });

    test('a 400 NoSegment from nearest returns null without latching', async () => {
        const fetch = installOsrmBackendFetch({
            selfHosted: () => jsonResponse({ code: 'NoSegment' }, { status: 400 }),
        });
        await expect(globalThis.tryNearest(NEAREST_SUFFIX)).resolves.toBeNull();
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(globalThis.isSelfHostedDown()).toBe(false);
    });

    test('a table refused inside a 200 rejects without latching or asking public', async () => {
        const fetch = installOsrmBackendFetch({
            selfHosted: () => jsonResponse({ code: 'NoTable' }),
        });
        await expect(globalThis.screeningTableFn({ lat: 62, lng: 25 }, [{ lat: 62.1, lng: 25.1 }]))
            .rejects.toThrow('NoTable');
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(globalThis.isSelfHostedDown()).toBe(false);
    });

    test('a 500 is an outage even when its body holds an OSRM code', async () => {
        const fetch = installOsrmBackendFetch({
            selfHosted: () => jsonResponse({ code: 'NoRoute' }, { status: 500 }),
            public: (u) => echoRoute(u),
        });
        await expect(globalThis.tryRoute(ROUTE_SUFFIX)).resolves.toBeTruthy();
        expect(fetch).toHaveBeenCalledTimes(2);
        expect(globalThis.isSelfHostedDown()).toBe(true);
    });

    test('a 400 whose body is not an OSRM code still latches and falls back', async () => {
        const fetch = installOsrmBackendFetch({
            selfHosted: () => jsonResponse('bad gateway', { status: 400 }),
            public: (u) => echoRoute(u),
        });
        const out = await globalThis.tryRoute(ROUTE_SUFFIX);
        expect(out).toBeTruthy();
        expect(fetch).toHaveBeenCalledTimes(2);
        expect(globalThis.isSelfHostedDown()).toBe(true);
    });
});
