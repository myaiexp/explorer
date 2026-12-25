// App loader and GET helper shared by server.test.ts and logs-route.test.ts. Each
// declares its own vi.mock of overpass.js and log.js; the dynamic imports below
// resolve to them.

import { type Mock } from 'vitest';
import { loadServer as loadIsolatedServer, type AppFetch } from './isolated-app.js';

// Fresh app on an isolated empty cache. The helper resets modules and points
// CACHE_PATH at a temp file before createApp(); re-importing here yields the
// vi.fns that app was wired to. freshness and target hold module-level state
// that /health reads, so they come from the same graph — a file-scope import
// would hand the test a different copy than the route sees.
export async function loadServer() {
    return loadIsolatedServer(async () => {
        const overpass = await import('../../src/overpass.js');
        const logMod = await import('../../src/log.js');
        const freshness = await import('../../src/overpass-freshness.js');
        const target = await import('../../src/overpass-target.js');
        return {
            junctionsMock: overpass.fetchJunctionsFromOverpass as unknown as Mock,
            getRecentLogs: logMod.getRecentLogs as unknown as Mock,
            logMock: logMod.log as unknown as Mock,
            freshness,
            target,
        };
    }, 'jsrv-');
}

export async function get(fetch: AppFetch, path: string): Promise<{ status: number; body: any }> {
    const res = await fetch(new Request('http://localhost' + path));
    return { status: res.status, body: await res.json() };
}
