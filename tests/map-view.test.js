// @vitest-environment jsdom
/**
 * Tests for map-view.js — the visited-layer render guard, layer bookkeeping
 * (clearMap / clearRouteLines), and getRouteColor fallback. Only this
 * suite loads the module for real (SCRIPT_DEPS fakes it for route-view;
 * visit-shape.test.js covers visitRenderParts in isolation) so a refactor that
 * dereferenced visit.distance again would pass the rest of the suite while
 * aborting app.js init on every page load.
 *
 * Leaflet is stubbed; visit-shape.js is real. storage.js is not loaded —
 * getVisits is a call-time global, stubbed per test.
 */
import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { loadScripts } from './helpers/load.js';
import { validRow } from './helpers/visit-row.js';

const DEFAULT_COLOR = '#E66100';

const ROUTE = [[62.24, 25.75], [62.28, 25.8]];

function layer(type, extra = {}) {
    return {
        type,
        ...extra,
        addTo(target) {
            target.addLayer(this);
            return this;
        },
        bindPopup(html) {
            this.popup = html;
            return this;
        },
        setStyle(style) {
            this.options = { ...this.options, ...style };
            return this;
        },
        setIcon(icon) {
            this.icon = icon;
            return this;
        },
    };
}

function container() {
    const layers = new Set();
    return {
        addLayer(l) { layers.add(l); },
        removeLayer(l) { layers.delete(l); },
        clearLayers() { layers.clear(); },
        layers() { return [...layers]; },
        ofType(type) { return [...layers].filter((l) => l.type === type); },
    };
}

let warn;

function installLeafletStub() {
    const pointLayer = (type) => (latlng, options) => layer(type, { latlng, options: { ...options } });
    globalThis.L = {
        tileLayer: (url, options) => layer('tileLayer', { url, options }),
        map: () => ({ ...container(), setView() { return this; } }),
        control: { layers: () => layer('control') },
        layerGroup: () => layer('layerGroup', container()),
        polyline: (coords, options) => layer('polyline', { coords, options: { ...options } }),
        circleMarker: pointLayer('circleMarker'),
        marker: pointLayer('marker'),
        circle: pointLayer('circle'),
        divIcon: (options) => options,
    };
}

beforeEach(() => {
    localStorage.clear();
    document.body.innerHTML = '<div id="map"></div>';
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    installLeafletStub();
    globalThis.getVisits = () => [];
    loadScripts('visit-shape', 'map-view');
});

afterEach(() => {
    warn.mockRestore();
});

describe('renderVisitedLayer', () => {
    test('skips a malformed row, draws the good ones, and warns once instead of throwing', () => {
        // Two drawable rows sandwich a row visitRenderParts rejects (no start/dest).
        // The unguarded .distance.toFixed path used to throw here and abort init.
        globalThis.getVisits = () => [
            validRow({ id: 'good-a', startLabel: 'A', routeCoords: ROUTE }),
            { destName: 'broken', distance: 'far' },
            validRow({
                id: 'good-b',
                startLat: 61.5,
                startLng: 23.8,
                destLat: 61.51,
                destLng: 23.81,
                startLabel: 'B',
                routeCoords: [[61.5, 23.8], [61.51, 23.81]],
            }),
        ];

        expect(() => renderVisitedLayer()).not.toThrow();

        const group = visitedLayerGroup;
        expect(group.ofType('circleMarker')).toHaveLength(4);
        expect(group.ofType('polyline')).toHaveLength(2);
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn.mock.calls[0][0]).toMatch(/skipped 1 unusable visit row/);
    });

    test('a stored row with no distance still draws (the init-brick dereference)', () => {
        globalThis.getVisits = () => [validRow({ distance: undefined })];
        expect(() => renderVisitedLayer()).not.toThrow();
        expect(visitedLayerGroup.ofType('circleMarker')).toHaveLength(2);
        expect(warn).not.toHaveBeenCalled();
        const destPopup = visitedLayerGroup.ofType('circleMarker')
            .map((m) => m.popup)
            .find((p) => p.startsWith('<br>'));
        expect(destPopup).toBeDefined();
    });

    test('escapes HTML in the start-label popup', () => {
        const poison = '<img src=x onerror=alert(1)>';
        globalThis.getVisits = () => [validRow({ startLabel: poison })];
        renderVisitedLayer();
        const popups = visitedLayerGroup.ofType('circleMarker').map((m) => m.popup);
        expect(popups.some((p) => p.includes('&lt;img src=x onerror=alert(1)&gt;'))).toBe(true);
        expect(popups.some((p) => p.includes('<img'))).toBe(false);
    });

    test('a second render replaces the overlay instead of stacking', () => {
        globalThis.getVisits = () => [validRow({ routeCoords: ROUTE })];
        renderVisitedLayer();
        renderVisitedLayer();
        expect(visitedLayerGroup.ofType('circleMarker')).toHaveLength(2);
        expect(visitedLayerGroup.ofType('polyline')).toHaveLength(1);
    });

    test('rings the start, pins the destination and draws each leg where it was walked', () => {
        const back = [[62.28, 25.8], [62.26, 25.7], [62.24, 25.75]];
        const visit = validRow({ routeCoords: ROUTE, returnRouteCoords: back });
        globalThis.getVisits = () => [visit];
        renderVisitedLayer();

        const markers = visitedLayerGroup.ofType('circleMarker');
        const start = markers.find((m) => m.popup.includes(visit.startLabel));
        const dest = markers.find((m) => m.popup.includes('4.2 km'));
        expect(start.latlng).toEqual([visit.startLat, visit.startLng]);
        expect(start.options.fillColor).toBe('#fff');
        expect(dest.latlng).toEqual([visit.destLat, visit.destLng]);
        expect(dest.options.fillColor).toBe(DEFAULT_COLOR);
        expect(visitedLayerGroup.ofType('polyline').map((l) => l.coords)).toEqual([ROUTE, back]);
    });
});

describe('drawRoutePair', () => {
    test('draws both legs as glow pairs and returns the combined coords', () => {
        const outbound = [[62.1, 25.7], [62.2, 25.8]];
        const ret = [[62.2, 25.8], [62.15, 25.75]];
        const all = drawRoutePair({ coords: outbound }, { coords: ret }, DEFAULT_COLOR);

        expect(all).toEqual([...outbound, ...ret]);
        const lines = map.ofType('polyline');
        expect(lines.map((l) => l.coords)).toEqual([outbound, outbound, ret, ret]);
        expect(lines.filter((l) => l.options.weight === 10)).toHaveLength(2);
        expect(lines.filter((l) => l.options.weight === 3.5)).toHaveLength(2);
        expect(lines.every((l) => l.options.color === DEFAULT_COLOR)).toBe(true);
    });

    test('a missing return leg draws only the outbound glow', () => {
        const outbound = [[62.1, 25.7], [62.2, 25.8]];
        expect(drawRoutePair({ coords: outbound }, null, DEFAULT_COLOR)).toEqual(outbound);
        expect(map.ofType('polyline')).toHaveLength(2);
    });
});

describe('addStartMarker', () => {
    test('puts the marker at the start', () => {
        addStartMarker(62.1, 25.7, 'here');
        expect(map.ofType('marker').map((m) => m.latlng)).toEqual([[62.1, 25.7]]);
    });

    // The label can come from a shared backup, so it is another account's text.
    test('escapes HTML in the start-label popup', () => {
        const { popup } = addStartMarker(62.1, 25.7, '<img src=x onerror=alert(1)>');
        expect(popup).toContain('&lt;img src=x onerror=alert(1)&gt;');
        expect(popup).not.toContain('<img');
    });
});

describe('addDestMarker', () => {
    test('puts the pin at the destination', () => {
        addDestMarker(62.2, 25.8, DEFAULT_COLOR);
        expect(map.ofType('marker').map((m) => m.latlng)).toEqual([[62.2, 25.8]]);
    });
});

describe('addRadiusCircles', () => {
    // Limits are in km; Leaflet takes a circle's radius in metres. Only the outer circle is filled.
    const OUTER = { latlng: [62.1, 25.7], radius: 5000, filled: true };
    const INNER = { latlng: [62.1, 25.7], radius: 1000, filled: false };

    test.each([
        ['both limits', 5, 1, [OUTER, INNER]],
        ['a zero minimum', 5, 0, [OUTER]],
        ['a zero maximum', 0, 1, [INNER]],
    ])('%s: one circle per non-zero limit, around the start', (_name, max, min, expected) => {
        addRadiusCircles(62.1, 25.7, max, min);
        const drawn = map.ofType('circle').map(({ latlng, options }) => (
            { latlng, radius: options.radius, filled: options.fillOpacity > 0 }));
        expect(drawn).toEqual(expected);
    });
});

describe('clearMap / clearRouteLines', () => {
    function drawSession() {
        drawRouteGlow([[62.1, 25.7], [62.2, 25.8]], DEFAULT_COLOR);
        addStartMarker(62.1, 25.7, 'here');
        addDestMarker(62.2, 25.8, DEFAULT_COLOR);
        addRadiusCircles(62.1, 25.7, 5, 1);
    }

    test('clearRouteLines removes only the polylines, keeping markers and circles', () => {
        drawSession();
        expect(map.ofType('polyline')).toHaveLength(2);
        expect(map.ofType('marker')).toHaveLength(2);
        expect(map.ofType('circle')).toHaveLength(2);

        clearRouteLines();

        expect(map.ofType('polyline')).toHaveLength(0);
        expect(map.ofType('marker')).toHaveLength(2);
        expect(map.ofType('circle')).toHaveLength(2);
        expect(map.ofType('layerGroup')).toHaveLength(1);
        expect(map.ofType('tileLayer')).toHaveLength(1);
    });

    test('clearMap removes markers, circles and polylines, leaving base layers', () => {
        drawSession();
        clearMap();

        expect(map.ofType('polyline')).toHaveLength(0);
        expect(map.ofType('marker')).toHaveLength(0);
        expect(map.ofType('circle')).toHaveLength(0);
        expect(map.ofType('layerGroup')).toHaveLength(1);
        expect(map.ofType('tileLayer')).toHaveLength(1);
    });
});

describe('base tile layers', () => {
    test('the OSM layer sends its tiles the origin as Referer, and never the path', () => {
        const osm = map.ofType('tileLayer')
            .find((l) => l.url.includes('tile.openstreetmap.org'));
        expect(osm).toBeDefined();
        // OSM serves a "403r Access blocked" tile to Referer-less requests.
        // The element attribute beats the document Referrer-Policy, so this
        // keeps the map drawn even if the live vhost drifts back to
        // no-referrer (the deploy snippet is not what nginx reads). It would
        // also beat a stricter document policy, so a value that sends the full
        // URL would give OSM the backup username in /wander/<username>.
        expect(osm.options.referrerPolicy).toBe('strict-origin');
    });
});

describe('getRouteColor', () => {
    test('falls back to the default for an unknown stored hex', () => {
        localStorage.setItem('walk_route_color', '#00ff00');
        expect(getRouteColor()).toBe(DEFAULT_COLOR);
    });

    test('returns a known palette hex as stored', () => {
        localStorage.setItem('walk_route_color', '#56B4E9');
        expect(getRouteColor()).toBe('#56B4E9');
    });

    test('missing storage uses the default', () => {
        expect(getRouteColor()).toBe(DEFAULT_COLOR);
    });
});

describe('applyRouteColor', () => {
    test('recolors live polylines and the dest pin without dropping them', () => {
        drawRouteGlow([[62.1, 25.7], [62.2, 25.8]], DEFAULT_COLOR);
        addDestMarker(62.2, 25.8, DEFAULT_COLOR);
        setRouteColor('#56B4E9');
        globalThis.getVisits = vi.fn(() => []);

        applyRouteColor();

        expect(getVisits).toHaveBeenCalledTimes(1);   // the visited walks are redrawn too

        for (const line of map.ofType('polyline')) {
            expect(line.options.color).toBe('#56B4E9');
        }
        expect(map.ofType('marker').some((m) => m.icon?.html?.includes('#56B4E9'))).toBe(true);
        expect(map.ofType('polyline')).toHaveLength(2);
    });
});
