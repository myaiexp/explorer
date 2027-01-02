/**
 * Tests for elevation.js — Open-Meteo sampling + per-coord interpolation, and
 * the user-visible profile chart. Focus: the request goes
 * through net.js's fetchWithTimeout, not bare fetch,
 * and the returned array is one altitude per input coord even when the
 * request itself is downsampled.
 *
 * The timeout is load-bearing on the FIT-export path: confirmFITExport AWAITS
 * fetchElevations after the modal has already closed, so without it a stalled
 * Open-Meteo leaves the user with no file, no error, and no spinner until the
 * browser's own multi-minute socket default fires. renderElevationChart is
 * the other public surface: hide on <2 samples, flat-range fallback, and
 * the gain/loss stats — route-view tests stub it, so this file owns it.
 */

import { describe, test, expect, afterEach, beforeEach, vi } from 'vitest';
import { loadScripts } from './helpers/load.js';
import { installCannedFetch, jsonResponse, stalledFetch } from './helpers/fetch-stub.js';
import { installElevationFetch, sentPoints } from './helpers/elevation-fetch.js';

// SCRIPT_DEPS.elevation → net (fetchWithTimeout) + geo-utils (haversineM).
loadScripts('elevation');

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
});

const coords = [[60.1, 24.9], [60.2, 25.0], [60.3, 25.1]];

describe('fetchElevations', () => {
    test('aborts a stalled request instead of hanging on the socket default', async () => {
        vi.useFakeTimers();
        stalledFetch();

        const pending = fetchElevations(coords);
        // Assert the rejection before advancing, so the timer firing has a handler
        // waiting and the run cannot report an unhandled rejection.
        const assertion = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
        await vi.advanceTimersByTimeAsync(10_000);
        await assertion;
    });

    test('passes an AbortSignal — the discriminator against a bare fetch', async () => {
        const fetchMock = installCannedFetch(jsonResponse({ elevation: [10, 20, 30] }));

        await expect(fetchElevations(coords)).resolves.toEqual([10, 20, 30]);
        const [url, init] = fetchMock.mock.calls[0];
        expect(url).toContain('api.open-meteo.com/v1/elevation');
        expect(init.signal).toBeInstanceOf(AbortSignal);
    });

    test('a non-OK response yields null', async () => {
        installCannedFetch(jsonResponse({}, { status: 503 }));
        await expect(fetchElevations(coords)).resolves.toBeNull();
    });

    // A 3-point route never exercises sampling (step stays 1).
    // 400 coords → step 5 → 81 Open-Meteo points; the public contract is still
    // one altitude per input coord, interpolated back onto the full polyline.
    test('a long polyline samples the Open-Meteo request but returns one elevation per coord', async () => {
        const n = 400;
        const long = Array.from({ length: n }, (_, i) => [60 + i * 0.001, 24.9]);
        const fetchMock = installElevationFetch();

        const result = await fetchElevations(long);
        expect(result).toHaveLength(n);

        const nLats = sentPoints(fetchMock).lats.length;
        expect(nLats).toBeLessThan(n);
        expect(nLats).toBeLessThanOrEqual(100);

        // Samples every `step` plus the last vertex. First sample → 100; last → 100+nLats-1.
        expect(result[0]).toBe(100);
        expect(result[n - 1]).toBe(100 + nLats - 1);
    });

    // Open-Meteo rejects >100 coordinates with a 400, and
    // fetchElevations turns that into null — a silently missing chart on every
    // route over 100 vertices. The cap is a hard API limit, so it is pinned here
    // across the whole shape of n rather than at one sample length.
    test.each([100, 101, 161, 199, 200, 201, 397, 500, 3000, 16000])(
        'a %i-vertex route sends at most 100 coordinates to Open-Meteo, its last one included',
        async (n) => {
            const long = Array.from({ length: n }, (_, i) => [60 + i * 0.001, 24.9]);
            const fetchMock = installElevationFetch();

            await fetchElevations(long);
            const { lats, lngs } = sentPoints(fetchMock);
            expect(lats.length).toBeLessThanOrEqual(100);
            expect(lngs).toHaveLength(lats.length);
            expect(lats.at(-1)).toBe(long.at(-1)[0].toFixed(4));
        },
    );

    // A route at or under the cap needs no downsampling at all — one Open-Meteo
    // reading per vertex, no interpolation error introduced for free.
    test('a route at the cap is sent 1:1, not downsampled', async () => {
        const n = 100;
        const long = Array.from({ length: n }, (_, i) => [60 + i * 0.001, 24.9]);
        const fetchMock = installElevationFetch();

        const result = await fetchElevations(long);
        expect(sentPoints(fetchMock).lats).toHaveLength(n);
        expect(result).toEqual(Array.from({ length: n }, (_, i) => 100 + i));
    });

    // A 200 that is not a series must hide the chart. Open-Meteo answers
    // `{ error: true, reason }` with status 200, and a short array would
    // otherwise be drawn against the wrong vertices.
    test('a 200 error body resolves to null', async () => {
        installCannedFetch(jsonResponse({
            error: true, reason: 'hourly latitude/longitude must not exceed 100 coordinates',
        }));
        await expect(fetchElevations(coords)).resolves.toBeNull();
    });

    test('a series shorter than the request resolves to null', async () => {
        installCannedFetch(jsonResponse({ elevation: [10, 20] }));
        await expect(fetchElevations(coords)).resolves.toBeNull();
    });

    // 101 vertices sample every second one, so vertex 1 lies between two samples.
    // It is a quarter of the way along that stretch: the nearest sample is 100 and
    // the midpoint by index is 150, and neither is the altitude there.
    test('a vertex between two samples is interpolated by distance along the path', async () => {
        const long = Array.from({ length: 101 }, (_, i) => [60 + i * 0.001, 24.9]);
        long[1] = [60.0005, 24.9];
        const fetchMock = installElevationFetch((i) => (i === 0 ? 100 : 200));

        const result = await fetchElevations(long);
        expect(sentPoints(fetchMock).lats.slice(0, 2)).toEqual(['60.0000', '60.0020']);
        expect(result[0]).toBe(100);
        expect(result[1]).toBeCloseTo(125, 3);
        expect(result[2]).toBe(200);
    });

    // Downsampled routes interpolate. A null sample takes its neighbour;
    // two nulls in a row become 0. Either path used to be NaN in the chart.
    test('null samples interpolate from the neighbour, never NaN', async () => {
        const n = 101;
        const long = Array.from({ length: n }, (_, i) => [60 + i * 0.001, 24.9]);
        // Samples land on vertices 0,2,4,… so [0]=null/[1]=40 brackets
        // vertex 1, and [2]=null/[3]=null brackets vertex 5.
        const firstSamples = [null, 40, null, null];
        installElevationFetch((i) => (i < firstSamples.length ? firstSamples[i] : 80));

        const result = await fetchElevations(long);
        expect(result).toHaveLength(n);
        expect(result.every((e) => Number.isFinite(e))).toBe(true);
        expect(result[0]).toBe(40);
        expect(result[1]).toBe(40);
        // Vertex 4 is the null sample. The walk uses a strict <, so that
        // vertex is still t=1 of the previous segment and a null right-hand
        // sample takes the left neighbour. Vertex 5 sits between two nulls.
        expect(result[4]).toBe(40);
        expect(result[5]).toBe(0);
        expect(result[6]).toBe(0);
    });
});

describe('renderElevationChart', () => {
    beforeEach(() => {
        document.body.innerHTML = '<div id="elevationContainer" class="active"></div>';
    });

    function container() {
        return document.getElementById('elevationContainer');
    }

    function statsText() {
        return [...container().querySelectorAll('.elevation-stats span')]
            .map((el) => el.textContent);
    }

    test('<2 samples removes .active and clears the chart', () => {
        renderElevationChart([10], '#E66100');
        expect(container().classList.contains('active')).toBe(false);
        expect(container().children).toHaveLength(0);

        container().classList.add('active');
        renderElevationChart(null, '#E66100');
        expect(container().classList.contains('active')).toBe(false);
        expect(container().children).toHaveLength(0);
    });

    test('a rising series shows rounded gain and 0 loss', () => {
        renderElevationChart([10.4, 20.4, 30.4], '#56B4E9');

        expect(container().classList.contains('active')).toBe(true);
        expect(container().querySelector('svg.elevation-chart')).not.toBeNull();
        expect(statsText()).toEqual(['10–30 m', '↑ 20 m', '↓ 0 m']);
    });

    test('a second route replaces the chart instead of adding one below it', () => {
        renderElevationChart([10, 20], '#56B4E9');
        renderElevationChart([5, 5], '#56B4E9');
        expect(container().querySelectorAll('svg')).toHaveLength(1);
        expect(statsText()).toEqual(['5–5 m', '↑ 0 m', '↓ 0 m']);
    });

    test('a falling series shows 0 gain and rounded loss', () => {
        renderElevationChart([30, 20, 10], '#56B4E9');
        expect(statsText()).toEqual(['10–30 m', '↑ 0 m', '↓ 20 m']);
    });

    test('the line spans the chart from the lowest to the highest point, with the area below it', () => {
        renderElevationChart([10, 30, 20], '#56B4E9');
        const svg = container().querySelector('svg');
        // One unit of padding above and below.
        expect(svg.getAttribute('viewBox')).toBe('0 0 300 64');
        expect(svg.querySelector('polyline').getAttribute('points'))
            .toBe('0.0,63.0 150.0,1.0 300.0,32.0');
        expect(svg.querySelector('path').getAttribute('d'))
            .toMatch(/^M0,64 .*L150\.0,1\.0 L300\.0,32\.0 L300,64 Z$/);
    });

    test('the area is filled with a gradient in the route color', () => {
        renderElevationChart([10, 30, 20], '#56B4E9');
        const svg = container().querySelector('svg');
        const [, id] = svg.querySelector('path').getAttribute('fill').match(/^url\(#(.+)\)$/);
        const gradient = svg.querySelector(`[id="${id}"]`);
        expect([...gradient.children].map((stop) => stop.getAttribute('stop-color'))).toEqual(['#56B4E9', '#56B4E9']);
    });

    test('a flat series still renders (range fallback) with 0 gain and 0 loss', () => {
        renderElevationChart([15, 15, 15], '#E66100');

        expect(container().classList.contains('active')).toBe(true);
        const svg = container().querySelector('svg.elevation-chart');
        expect(svg).not.toBeNull();
        // range = max-min || 1, so every point maps to a finite y instead of NaN.
        const points = svg.querySelector('polyline').getAttribute('points');
        expect(points).not.toMatch(/NaN/);
        expect(statsText()).toEqual(['15–15 m', '↑ 0 m', '↓ 0 m']);
    });
});
