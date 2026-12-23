// @vitest-environment jsdom
/**
 * Tests for the elevation half of route-view.js's renderRouteTail: the chart in
 * #elevationContainer always belongs to the route on screen, or is hidden.
 *
 * elevation.js is loaded for real so the assertions read the container the user
 * sees; only its network call (fetchElevations) is replaced, by promises the
 * tests settle by hand.
 */
import { describe, test, expect, beforeEach, vi } from 'vitest';
import { loadScripts } from './helpers/load.js';

const PANEL_HTML = `
  <div id="elevationContainer"></div>
  <a id="directionsLink"></a>
  <span id="distanceBadge"></span>
  <span id="walkBadge"></span>
  <span id="bikeBadge"></span>
  <span id="carBadge"></span>`;

const COLOR = '#ff0000';
const leg = (...coords) => ({ coords, distance: 1000, duration: 600 });
const OUT = leg([62.1, 25.7], [62.2, 25.8]);
const BACK = leg([62.2, 25.8], [62.15, 25.75], [62.1, 25.7]);

let requests;

beforeEach(() => {
    document.body.innerHTML = PANEL_HTML;
    globalThis.drawRouteGlow = vi.fn();
    globalThis.drawRoutePair = (outbound, ret) => [...(outbound?.coords ?? []), ...(ret?.coords ?? [])];
    globalThis.map = { fitBounds: vi.fn() };
    globalThis.L = { latLngBounds: () => ({ pad: () => ({}) }) };
    loadScripts('elevation', 'route-view', 'session');

    requests = [];
    globalThis.fetchElevations = vi.fn(() => {
        const request = Promise.withResolvers();
        requests.push(request);
        return request.promise;
    });
});

const container = () => document.getElementById('elevationContainer');
const chartShown = () => container().classList.contains('active');
const rangeShown = () => container().querySelector('.elevation-stats span').textContent;

function render(outbound, ret, color = COLOR) {
    renderRouteTail(62.1, 25.7, 62.2, 25.8, outbound, ret, 'round', color, { fallbackStraight: true });
}

// A macrotask, so every .then/.catch chained on the request has run.
const settled = () => new Promise(resolve => setTimeout(resolve, 0));

async function showChart(elevations) {
    render(OUT, BACK);
    requests.at(-1).resolve(elevations);
    await settled();
    expect(chartShown()).toBe(true);
}

describe('renderRouteTail — elevation chart', () => {
    test('requests the combined legs and charts the result in the route color', async () => {
        render(OUT, BACK, '#00ff00');
        expect(fetchElevations).toHaveBeenCalledExactlyOnceWith([...OUT.coords, ...BACK.coords]);

        requests[0].resolve([100, 120]);
        await settled();

        expect(chartShown()).toBe(true);
        expect(rangeShown()).toBe('100–120 m');
        expect(container().querySelector('polyline').getAttribute('stroke')).toBe('#00ff00');
    });

    test('a new route hides the previous chart while its own loads', async () => {
        await showChart([100, 120]);
        render(OUT, BACK);
        expect(chartShown()).toBe(false);
    });

    test('the previous chart stays hidden when the new request fails', async () => {
        await showChart([100, 120]);
        render(OUT, BACK);
        requests.at(-1).reject(new Error('timeout'));
        await settled();
        expect(chartShown()).toBe(false);
    });

    test('a route without geometry hides the previous chart and requests nothing', async () => {
        await showChart([100, 120]);
        render(null, null);
        expect(chartShown()).toBe(false);
        expect(fetchElevations).toHaveBeenCalledTimes(1);
    });

    test('a late response for a replaced route does not overwrite the current chart', async () => {
        render(OUT, BACK);
        render(BACK, OUT);
        requests[1].resolve([200, 230]);
        await settled();
        requests[0].resolve([100, 120]);
        await settled();
        expect(rangeShown()).toBe('200–230 m');
    });

    test('a late response does not chart a route without geometry', async () => {
        render(OUT, BACK);
        render(null, null);
        requests[0].resolve([100, 120]);
        await settled();
        expect(chartShown()).toBe(false);
    });
});
