// @vitest-environment jsdom
/**
 * Tests for route-view.js — displayRoute / renderRouteTail / buildDirectionsUrl
 * / updateDurationBadges. The walk-form reads are route-options.test.js.
 *
 * SCRIPT_DEPS pulls session-state, measured-walk, geometry, result-panel. session.js is loaded
 * extra so computeRouteTotals / routeSessionFields are real. map-view /
 * elevation / favorites are faked on globalThis.
 */
import { describe, test, expect, beforeEach, vi } from 'vitest';
import { loadScripts } from './helpers/load.js';

const PANEL_HTML = `
  <button id="markVisitedBtn">Mark as visited</button>
  <button id="favoriteBtn"></button>
  <div id="elevationContainer"></div>
  <div id="resultPanel"></div>
  <div id="destName"></div>
  <div id="destCoords"></div>
  <a id="streetViewLink"></a>
  <a id="directionsLink"></a>
  <span id="distanceBadge"></span>
  <span id="walkBadge"></span>
  <span id="bikeBadge"></span>
  <span id="carBadge"></span>
  <select id="locationTypeSelect"><option value="park">park</option></select>
  <input id="spreadSlider" type="range" value="50">
  <input type="checkbox" id="avoidBacktracking">`;

const START = { lat: 62.1, lng: 25.7 };
const DEST  = { lat: 62.2, lng: 25.8 };
const COLOR = '#ff0000';

beforeEach(() => {
    document.body.innerHTML = PANEL_HTML;
    globalThis.updateFavoriteBtn = () => {};
    globalThis.getRouteColor = () => COLOR;
    globalThis.addStartMarker = vi.fn();
    globalThis.addDestMarker = vi.fn();
    globalThis.addRadiusCircles = vi.fn();
    globalThis.fetchElevations = vi.fn(() => Promise.resolve([]));
    globalThis.renderElevationChart = vi.fn();
    globalThis.drawRouteGlow = vi.fn();
    globalThis.drawRoutePair = vi.fn((outbound, ret) => {
        const all = [];
        if (outbound?.coords) all.push(...outbound.coords);
        if (ret?.coords) all.push(...ret.coords);
        return all;
    });
    globalThis.map = { fitBounds: vi.fn() };
    globalThis.L = { latLngBounds: (coords) => ({ pad: (n) => ({ coords, n }) }) };
    loadScripts('route-view', 'session');
});

function waypoint(p) {
    return `${p.lat.toFixed(6)},${p.lng.toFixed(6)}`;
}

describe('updateDurationBadges', () => {
    test('one-way vs round-trip copy', () => {
        updateDurationBadges(3.2, 1800, 'one-way');
        expect(document.getElementById('distanceBadge').textContent).toBe('3.2 km one way');
        updateDurationBadges(6.4, 3600, 'round');
        expect(document.getElementById('distanceBadge').textContent).toBe('6.4 km round trip');
    });

    test('walk badge hides when duration is 0 and shows minutes otherwise', () => {
        updateDurationBadges(3, 0, 'round');
        expect(document.getElementById('walkBadge').style.display).toBe('none');
        updateDurationBadges(3, 1800, 'round');
        expect(document.getElementById('walkBadge').textContent).toBe('🚶 ~30 min');
        expect(document.getElementById('walkBadge').style.display).toBe('inline-block');
    });
});

describe('buildDirectionsUrl', () => {
    // Four equal steps, so the 25/50/75% points are the three inner vertices.
    const leg = (coords) => ({ coords, distance: 1000, duration: 600 });
    const OUT = leg([[62.1, 25.7], [62.1, 25.71], [62.1, 25.72], [62.1, 25.73], [62.1, 25.74]]);
    const BACK = leg([[62.1, 25.74], [62.1, 25.73], [62.1, 25.72], [62.1, 25.71], [62.1, 25.7]]);
    const waypointsOf = (url) => (new URL(url).searchParams.get('waypoints') ?? '').split('|');
    const link = (tripMode, outbound, ret) =>
        buildDirectionsUrl(START.lat, START.lng, DEST.lat, DEST.lng, tripMode, outbound, ret);

    test('one-way has origin→dest and no waypoints', () => {
        const url = link('one-way', OUT, null);
        expect(url).toContain('origin=62.1,25.7');
        expect(url).toContain('destination=62.2,25.8');
        expect(url).not.toContain('waypoints=');
    });

    test('round trip passes through the drawn legs in walking order, around the dest', () => {
        const url = link('round', OUT, BACK);
        expect(url).toContain(`origin=${START.lat},${START.lng}`);
        expect(url).toContain(`destination=${START.lat},${START.lng}`);
        expect(waypointsOf(url)).toEqual([
            '62.100000,25.710000', '62.100000,25.720000', '62.100000,25.730000',
            waypoint(DEST),
            '62.100000,25.730000', '62.100000,25.720000', '62.100000,25.710000',
        ]);
    });

    test('a missing or coord-less leg contributes no waypoints', () => {
        expect(waypointsOf(link('round', null, null))).toEqual([waypoint(DEST)]);
        expect(waypointsOf(link('round', undefined, undefined))).toEqual([waypoint(DEST)]);
        // restoreResult's stub for an entry stored without return geometry.
        expect(waypointsOf(link('round', OUT, leg([])))).toHaveLength(4);
    });
});

// The form can change while a build runs, and a stored entry is reopened under
// whatever the form shows now. Neither may alter the link to the route on screen.
describe('the directions link follows the drawn route, not the live form', () => {
    const outbound = { coords: [[62.1, 25.7], [62.15, 25.7], [62.2, 25.8]], distance: 3000, duration: 2000 };
    const ret = { coords: [[62.2, 25.8], [62.15, 25.85], [62.1, 25.7]], distance: 3000, duration: 2000 };

    test('spread and avoid-backtracking changes leave the link unchanged', () => {
        const hrefWith = (spread, avoid) => {
            document.getElementById('spreadSlider').value = spread;
            document.getElementById('avoidBacktracking').checked = avoid;
            renderRouteTail(START.lat, START.lng, DEST.lat, DEST.lng, outbound, ret, 'round', COLOR);
            return document.getElementById('directionsLink').href;
        };
        const first = hrefWith('0', false);
        expect(first).toContain('waypoints=');
        expect(hrefWith('100', true)).toBe(first);
    });
});

describe('renderRouteTail — fallbackStraight', () => {
    const args = () => [START.lat, START.lng, DEST.lat, DEST.lng, null, null, 'round', COLOR];

    test('labels the distance badge as straight-line when no route was built', () => {
        renderRouteTail(...args(), { fallbackStraight: true });
        expect(document.getElementById('distanceBadge').textContent).toMatch(/straight line/i);
    });

    test('hides the bike and car badges when no route was built', () => {
        renderRouteTail(...args(), { fallbackStraight: true });
        expect(document.getElementById('bikeBadge').style.display).toBe('none');
        expect(document.getElementById('carBadge').style.display).toBe('none');
    });

    test('a later real route restores the bike and car badges', () => {
        renderRouteTail(...args(), { fallbackStraight: true });
        // Both legs: on a round trip a lone outbound is a partial estimate, and
        // the badges stay hidden for that too (idea #3807).
        const outbound = { coords: [[START.lat, START.lng], [DEST.lat, DEST.lng]], distance: 3200, duration: 2400 };
        renderRouteTail(START.lat, START.lng, DEST.lat, DEST.lng, outbound, outbound, 'round', COLOR, { fallbackStraight: true });
        expect(document.getElementById('bikeBadge').style.display).toBe('inline-block');
        expect(document.getElementById('carBadge').style.display).toBe('inline-block');
        expect(document.getElementById('distanceBadge').textContent).not.toMatch(/straight line/i);
    });

    test('draws a dashed straight line when both legs are missing and fallbackStraight is true', () => {
        renderRouteTail(...args(), { fallbackStraight: true });
        expect(drawRouteGlow).toHaveBeenCalledTimes(1);
        expect(drawRouteGlow).toHaveBeenCalledWith(
            [[START.lat, START.lng], [DEST.lat, DEST.lng]],
            COLOR,
            { dashed: true },
        );
        expect(map.fitBounds).toHaveBeenCalledTimes(1);
    });

    test('does not draw the dashed line when fallbackStraight is false', () => {
        renderRouteTail(...args(), { fallbackStraight: false });
        expect(drawRouteGlow).not.toHaveBeenCalled();
        expect(map.fitBounds).not.toHaveBeenCalled();
    });

    test('does not draw the dashed line when a leg produced coords', () => {
        const outbound = { coords: [[START.lat, START.lng], [DEST.lat, DEST.lng]], distance: 1000, duration: 600 };
        renderRouteTail(START.lat, START.lng, DEST.lat, DEST.lng, outbound, null, 'round', COLOR, { fallbackStraight: true });
        expect(drawRouteGlow).not.toHaveBeenCalled();
        expect(drawRoutePair).toHaveBeenCalledWith(outbound, null, COLOR);
    });

    test('undefined legs are treated like missing (generate.js failed-smart-build path)', () => {
        renderRouteTail(START.lat, START.lng, DEST.lat, DEST.lng, undefined, undefined, 'round', COLOR, { fallbackStraight: true });
        expect(drawRouteGlow).toHaveBeenCalledWith(
            [[START.lat, START.lng], [DEST.lat, DEST.lng]],
            COLOR,
            { dashed: true },
        );
    });
});

describe('displayRoute', () => {
    const displayed = (over = {}) => displayRoute({
        startLat: START.lat, startLng: START.lng,
        destLat: DEST.lat, destLng: DEST.lng,
        outbound: null, ret: null, locationInput: 'Jyväskylä',
        destName: 'Park', tripMode: 'round', ...over,
    });

    test('destName uses textContent — HTML in the name is not injected', () => {
        const poison = '<img src=x onerror="alert(1)">';
        displayed({ destName: poison });
        const nameEl = document.getElementById('destName');
        expect(nameEl.querySelector('img')).toBeNull();
        const a = nameEl.querySelector('a');
        expect(a).not.toBeNull();
        expect(a.textContent).toBe(poison);
        expect(a.href).toContain(encodeURIComponent(poison));
        expect(nameEl.style.display).toBe('block');
    });

    test('missing destName hides the name slot', () => {
        displayed({ destName: null });
        const nameEl = document.getElementById('destName');
        expect(nameEl.style.display).toBe('none');
        expect(nameEl.childNodes).toHaveLength(0);
    });

    test('one-way badge copy goes through the render tail', () => {
        const outbound = { coords: [[START.lat, START.lng]], distance: 3200, duration: 1800 };
        displayed({ outbound, tripMode: 'one-way' });
        expect(document.getElementById('distanceBadge').textContent).toBe('3.2 km one way');
    });

    test('round-trip badge copy with no legs uses the straight-line double, labelled as such', () => {
        displayed({ tripMode: 'round' });
        const straight = haversineKm(START.lat, START.lng, DEST.lat, DEST.lng);
        // The number is still the crow-flies double (computeRouteTotals is
        // unchanged); what changed is that it no longer claims to be a walk.
        expect(document.getElementById('distanceBadge').textContent)
            .toBe(`~${(straight * 2).toFixed(1)} km straight line`);
    });

    // Idea #3807: a round trip whose return leg alone failed is half measured,
    // half crow-flies, and its duration counts only the leg that routed. The
    // badge used to present that total as a plain measured walk and derive bike
    // / car times from it.
    describe('partially estimated round trip', () => {
        const outbound = { coords: [[START.lat, START.lng]], distance: 3200, duration: 1800 };

        test('distance badge marks the total as an estimate', () => {
            displayed({ outbound, ret: null, tripMode: 'round' });
            const straight = haversineKm(START.lat, START.lng, DEST.lat, DEST.lng);
            expect(document.getElementById('distanceBadge').textContent)
                .toBe(`~${(3.2 + straight).toFixed(1)} km round trip (est.)`);
        });

        test('drops the walk / bike / car times derived from it', () => {
            displayed({ outbound, ret: null, tripMode: 'round' });
            expect(document.getElementById('walkBadge').style.display).toBe('none');
            expect(document.getElementById('bikeBadge').style.display).toBe('none');
            expect(document.getElementById('carBadge').style.display).toBe('none');
        });

        test('a fully measured round trip keeps the plain copy and the times', () => {
            displayed({ outbound, ret: outbound, tripMode: 'round' });
            expect(document.getElementById('distanceBadge').textContent).toBe('6.4 km round trip');
            expect(document.getElementById('walkBadge').style.display).toBe('inline-block');
            expect(document.getElementById('bikeBadge').style.display).toBe('inline-block');
        });
    });

    test('displayRoute always requests the straight-line fallback (first render)', () => {
        displayed();
        expect(drawRouteGlow).toHaveBeenCalledWith(
            [[START.lat, START.lng], [DEST.lat, DEST.lng]],
            COLOR,
            { dashed: true },
        );
    });

    // Finding #7311: poiCategory used to be read off #locationTypeSelect, so
    // restore / pick-on-map / share-link stamped whatever the form currently
    // showed. The session field is now an explicit argument; the live dropdown
    // is only the generate path's input, forwarded by generate.js.
    test('stamps the passed poiCategory onto the session, ignoring the dropdown', () => {
        document.getElementById('locationTypeSelect').innerHTML =
            '<option value="food" selected>food</option>';
        displayed({ poiCategory: 'nature' });
        expect(getCurrentSession().poiCategory).toBe('nature');
    });

    test('omitted poiCategory is null even when the dropdown has a value', () => {
        expect(document.getElementById('locationTypeSelect').value).toBe('park');
        displayed();
        expect(getCurrentSession().poiCategory).toBeNull();
    });

    test('explicit null poiCategory stays null', () => {
        displayed({ poiCategory: null });
        expect(getCurrentSession().poiCategory).toBeNull();
    });
});
