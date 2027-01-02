// @vitest-environment jsdom
/**
 * The spread reroute end to end over the real form reader, dispatch and loop
 * builders, with only fetch and the map layer faked: each reroute must ask for
 * the junctions its own envelope and road preset need. spread-control.test.js
 * (slider and stepper debounce) and spread-reroute.test.js (session rewrite,
 * failures) fake buildRouteForMode, so they cannot see what reaches
 * junctions-cache.
 */
import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { loadScripts } from './helpers/load.js';
import { jsonResponse } from './helpers/fetch-stub.js';
import { installOsrmKindFetch } from './helpers/osrm-fetch.js';
import { installToastStubs } from './helpers/toast-stubs.js';

const START = { lat: 62.1, lng: 25.7 };
// Due north, ~1.9 km: an axis-aligned trip's bbox is only as wide as the offset
// padding, so a corridor fetched at 50% spread does not reach the 100% vias.
const DEST = { lat: 62.117, lng: 25.7 };

const FORM_HTML = `
  <input type="range" id="spreadSlider" min="0" max="100" value="50" step="5">
  <input type="checkbox" id="winterMode">
  <input type="checkbox" id="avoidBacktracking">
  <input id="maxDistance" value="5">
  <div id="loading"><p></p></div>
  <button id="generateBtn"></button>
`;

let errors;
let fetch;

beforeEach(() => {
    document.body.innerHTML = FORM_HTML;
    ({ errors } = installToastStubs());
    globalThis.getRouteColor = () => '#ff0000';
    globalThis.clearRouteLines = vi.fn();
    globalThis.renderRouteTail = vi.fn(() => ({ totalWalkKm: 4 }));
    loadScripts('route-options', 'loop-builders', 'route-dispatch',
        'session-state', 'measured-walk', 'session', 'loading', 'spread-control');
    resetOsrmFallbackState();
    fetch = installOsrmKindFetch({
        junctions: () => jsonResponse({ junctions: [{ lat: 62.108, lng: 25.7 }] }),
    });
    setCurrentSession({
        startLat: START.lat, startLng: START.lng, destLat: DEST.lat, destLng: DEST.lng,
        tripMode: 'round',
    });
});

afterEach(() => {
    vi.unstubAllGlobals();
});

function corridorRequests() {
    return fetch.mock.calls
        .filter(([url]) => String(url).includes('/junctions'))
        .map(([, init]) => JSON.parse(init.body));
}

function contains(bbox, { lat, lng }) {
    const [minLat, minLng, maxLat, maxLng] = bbox.split(',').map(Number);
    const eps = 1e-9;
    return lat >= minLat - eps && lat <= maxLat + eps && lng >= minLng - eps && lng <= maxLng + eps;
}

describe('spread reroute corridor', () => {
    test('widening the spread requests a corridor that contains the wider vias', async () => {
        await rerouteWithCurrentSpread();
        document.getElementById('spreadSlider').value = '100';
        await rerouteWithCurrentSpread();

        expect(errors).toEqual([]);
        const requests = corridorRequests();
        expect(requests).toHaveLength(2);
        const { rightVias, leftVias } = loopVias(
            START.lat, START.lng, DEST.lat, DEST.lng, computeSpreadParams(100));
        const vias = [...rightVias, ...leftVias];
        expect(vias.every(v => contains(requests[0].bbox, v))).toBe(false); // the old corridor is too narrow
        expect(vias.every(v => contains(requests[1].bbox, v))).toBe(true);
    });

    test('turning winter mode on requests the winter road set', async () => {
        await rerouteWithCurrentSpread();
        document.getElementById('winterMode').checked = true;
        await rerouteWithCurrentSpread();

        expect(errors).toEqual([]);
        expect(corridorRequests().map(r => r.exclude)).toEqual(['default', 'winter']);
    });
});
