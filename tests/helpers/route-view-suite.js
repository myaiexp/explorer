// Shared setup for the suites that run the real route-view.js — panel, fakes, route args.
/**
 * route-view.test.js, route-view-elevation.test.js and mark-visited.test.js all
 * render through route-view.js. Its map, elevation and favorites collaborators
 * are faked here, once; session.js is real, so a suite loads it by name.
 */
import { vi } from 'vitest';
import { INDEX_HTML } from './index-html.js';

/** The real page's result panel, so an element added there needs no fixture edit. */
export const RESULT_PANEL_HTML = new DOMParser()
    .parseFromString(INDEX_HTML, 'text/html')
    .getElementById('resultPanel').outerHTML;

export const START = { lat: 62.1, lng: 25.7 };
export const DEST = { lat: 62.2, lng: 25.8 };
export const COLOR = '#ff0000';

/**
 * Install fresh spies for everything route-view.js calls outside its
 * SCRIPT_DEPS. Call from beforeEach, before loadScripts: a suite that wants one
 * of these for real loads that script afterwards and replaces the fake.
 *
 * drawRoutePair returns the legs' combined coords like map-view.js's, which is
 * how renderRouteTail knows whether a route was built. Unlike the real one it
 * does not call drawRouteGlow, so a drawRouteGlow call is always the dashed
 * straight-line fallback.
 */
export function installRouteViewFakes() {
    globalThis.getRouteColor = vi.fn(() => COLOR);
    globalThis.addStartMarker = vi.fn();
    globalThis.addDestMarker = vi.fn();
    globalThis.addRadiusCircles = vi.fn();
    globalThis.drawRouteGlow = vi.fn();
    globalThis.drawRoutePair = vi.fn((outbound, ret) => [
        ...(outbound ? outbound.coords : []),
        ...(ret ? ret.coords : []),
    ]);
    globalThis.map = { fitBounds: vi.fn() };
    globalThis.L = { latLngBounds: (coords) => ({ pad: (n) => ({ coords, n }) }) };
    globalThis.fetchElevations = vi.fn(() => Promise.resolve([]));
    globalThis.renderElevationChart = vi.fn();
    globalThis.updateFavoriteBtn = vi.fn();
}

/** displayRoute for a round trip START → DEST with no routed legs, plus overrides. */
export function displayed(over = {}) {
    return globalThis.displayRoute({
        startLat: START.lat, startLng: START.lng,
        destLat: DEST.lat, destLng: DEST.lng,
        outbound: null, ret: null, locationInput: 'Jyväskylä',
        destName: 'Park', tripMode: 'round', ...over,
    });
}
