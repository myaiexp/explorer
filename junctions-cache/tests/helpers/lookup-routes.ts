// App loader for the suites that drive the lookup routes with both Overpass
// fetchers faked. Each suite declares its own vi.mock of overpass.js (with
// runOverpassQuery and fetchJunctionsFromOverpass as vi.fns) and log.js; the
// dynamic imports below resolve to them.

import { type Mock } from 'vitest';
import { loadServer as loadIsolatedServer } from './isolated-app.js';

export async function loadServer() {
    return loadIsolatedServer(async () => {
        const overpass = await import('../../src/overpass.js');
        const logMod = await import('../../src/log.js');
        return {
            queryMock: overpass.runOverpassQuery as unknown as Mock,
            junctionsMock: overpass.fetchJunctionsFromOverpass as unknown as Mock,
            logMock: logMod.log as unknown as Mock,
        };
    }, 'jlookup-');
}
