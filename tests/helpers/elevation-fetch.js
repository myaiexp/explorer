// Open-Meteo elevation fixtures — a fetch stub that answers one altitude per point sent.
/**
 * The one copy of the Open-Meteo wire format the suites rely on:
 *
 * - Request: `/v1/elevation?latitude=60.1,60.2&longitude=24.9,25.0`, two
 *   comma-separated lists of equal length.
 * - Body: `{ elevation: [100, 101] }`, one value per requested latitude.
 *
 * A fixed reply (an error body, a short series, a 503) needs none of this:
 * use installCannedFetch from ./fetch-stub.js.
 */
import { vi } from 'vitest';
import { jsonResponse, requestOf } from './fetch-stub.js';

const ENDPOINT = 'https://api.open-meteo.com/v1/elevation';

function pointsIn(url) {
    const { origin, pathname, searchParams } = new URL(url);
    if (origin + pathname !== ENDPOINT) throw new Error(`unexpected fetch: ${url}`);
    return {
        lats: searchParams.get('latitude').split(','),
        lngs: searchParams.get('longitude').split(','),
    };
}

/**
 * Answer every elevation request with `valueAt(i)` for the i-th point sent.
 * Installed via vi.stubGlobal, so the suite's afterEach calls vi.unstubAllGlobals().
 */
export function installElevationFetch(valueAt = (i) => 100 + i) {
    const fetchMock = vi.fn(async (url) => jsonResponse({
        elevation: pointsIn(url).lats.map((_, i) => valueAt(i)),
    }));
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
}

/** The points of the one request made, as `{ lats, lngs }`, each the strings sent. */
export function sentPoints(fetchMock) {
    return pointsIn(requestOf(fetchMock).url);
}
