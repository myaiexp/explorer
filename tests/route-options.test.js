// @vitest-environment jsdom
/**
 * Tests for route-options.js — the one owner of the walk-form reads: trip mode,
 * spread, readRouteBuildOptions, and the distance label that follows trip mode.
 * geometry (computeSpreadParams) is real; osrm.js's isSelfHostedDown is faked.
 */
import { describe, test, expect, beforeEach, vi } from 'vitest';
import { readFileSync, readdirSync } from 'fs';
import { resolve } from 'path';
import { loadScripts } from './helpers/load.js';
import { routeBuildOptions, installRouteOptionsStub } from './helpers/route-options-stub.js';

const FORM_HTML = `
  <input id="spreadSlider" type="range" value="50">
  <input type="checkbox" id="winterMode">
  <input type="checkbox" id="avoidBacktracking">
  <input id="maxDistance" value="5">
  <input type="radio" name="tripMode" id="roundTrip" value="round" checked>
  <input type="radio" name="tripMode" id="oneWay" value="one-way">
  <label id="distanceLabel">Round-trip distance (km)</label>`;

beforeEach(() => {
    document.body.innerHTML = FORM_HTML;
    globalThis.isSelfHostedDown = vi.fn(() => false);
    loadScripts('route-options');
});

describe('getSpreadParams', () => {
    test('reads the slider and forwards the integer to computeSpreadParams', () => {
        document.getElementById('spreadSlider').value = '0';
        expect(getSpreadParams()).toEqual(computeSpreadParams(0));
        document.getElementById('spreadSlider').value = '100';
        expect(getSpreadParams()).toEqual(computeSpreadParams(100));
        document.getElementById('spreadSlider').value = '50';
        expect(getSpreadParams()).toEqual(computeSpreadParams(50));
    });
});

describe('readRouteBuildOptions', () => {
    function setModes({ winter = false, maxKm = '5', spread = '50' } = {}) {
        document.getElementById('winterMode').checked = winter;
        document.getElementById('maxDistance').value = maxKm;
        document.getElementById('spreadSlider').value = spread;
    }

    test('returns every route option read off the form', () => {
        setModes({ winter: true, maxKm: '12.5', spread: '100' });
        expect(readRouteBuildOptions('round')).toEqual({
            tripMode: 'round',
            winterMode: true,
            maxKm: 12.5,
            spread: computeSpreadParams(100),
            degraded: false,
            avoidBacktracking: false,
        });
    });

    test('readRouteBuildOptions reports degraded when the latch is live', () => {
        globalThis.isSelfHostedDown = vi.fn(() => true);
        expect(readRouteBuildOptions('round').degraded).toBe(true);
    });

    test('readRouteBuildOptions reports degraded false when self-hosted is healthy', () => {
        globalThis.isSelfHostedDown = vi.fn(() => false);
        expect(readRouteBuildOptions('round').degraded).toBe(false);
    });

    // Dest-pool winter filtering is independent of loop shape, so the helper
    // does not re-gate winterMode on one-way.
    test('one-way keeps its trip mode and the winterMode setting', () => {
        setModes({ winter: true });
        const opts = readRouteBuildOptions('one-way');
        expect(opts.tripMode).toBe('one-way');
        expect(opts.winterMode).toBe(true);
    });

    test('winterMode is read independently of tripMode', () => {
        setModes({ winter: true });
        expect(readRouteBuildOptions('round').winterMode).toBe(true);
        setModes({ winter: false });
        expect(readRouteBuildOptions('round').winterMode).toBe(false);
    });

    // Every other case here leaves the box unchecked, so a readRouteBuildOptions
    // that hardcoded avoidBacktracking: false would pass all of them.
    test('avoidBacktracking follows the #avoidBacktracking checkbox', () => {
        document.getElementById('avoidBacktracking').checked = true;
        expect(readRouteBuildOptions('round').avoidBacktracking).toBe(true);
        document.getElementById('avoidBacktracking').checked = false;
        expect(readRouteBuildOptions('round').avoidBacktracking).toBe(false);
    });
});

// Suites that fake the form read take their options from this stub, so it has to
// return what the real function does.
describe('helpers/route-options-stub.js', () => {
    test.each(['round', 'one-way'])('defaults equal the real read of a default form (%s)', (tripMode) => {
        expect(routeBuildOptions(tripMode)).toStrictEqual(readRouteBuildOptions(tripMode));
    });

    test('the installed stub applies overrides and echoes the trip mode', () => {
        installRouteOptionsStub({ degraded: true });
        expect(readRouteBuildOptions('one-way'))
            .toStrictEqual(routeBuildOptions('one-way', { degraded: true }));
        expect(readRouteBuildOptions('one-way').degraded).toBe(true);
    });

    test('an override that is not a build option throws', () => {
        expect(() => routeBuildOptions('round', { smartRouting: true })).toThrow(/smartRouting/);
    });
});

describe('readTripMode', () => {
    test('returns the checked radio value', () => {
        expect(readTripMode()).toBe('round');
        document.getElementById('oneWay').checked = true;
        expect(readTripMode()).toBe('one-way');
    });
});

describe('syncDistanceLabel', () => {
    test('one-way vs round-trip copy', () => {
        document.getElementById('oneWay').checked = true;
        document.getElementById('roundTrip').checked = false;
        syncDistanceLabel();
        expect(document.getElementById('distanceLabel').textContent).toBe('One-way distance (km)');

        document.getElementById('oneWay').checked = false;
        document.getElementById('roundTrip').checked = true;
        syncDistanceLabel();
        expect(document.getElementById('distanceLabel').textContent).toBe('Round-trip distance (km)');
    });
});

describe('routing-mode form policy has a single owner', () => {
    const root = resolve(__dirname, '..');
    const src = (name) => readFileSync(resolve(root, name), 'utf8');

    test('callers do not re-read winterMode from the DOM', () => {
        for (const file of ['route-restore.js', 'spread-control.js', 'generate.js']) {
            expect(src(file), file).not.toMatch(/getElementById\('winterMode'\)/);
        }
    });

    test('no other script reads the trip-mode radio or the loop-shape controls', () => {
        for (const file of ['route-view.js', 'generate.js', 'pick-mode.js', 'settings.js', 'route-restore.js']) {
            expect(src(file), file).not.toMatch(/tripMode"\]:checked/);
            expect(src(file), file).not.toMatch(/getElementById\('avoidBacktracking'\)/);
        }
        expect(src('route-view.js')).not.toMatch(/spreadSlider|winterMode|maxDistance/);
    });

    // No form control turns the junction loop off for a healthy round trip.
    test('no repo-root .js or index.html references the deleted #smartRouting element', () => {
        const rootScripts = readdirSync(root).filter((f) => f.endsWith('.js'));
        for (const file of rootScripts) {
            const text = src(file);
            expect(text, file).not.toMatch(/getElementById\(['"]smartRouting['"]\)/);
        }
        expect(src('index.html')).not.toMatch(/id=["']smartRouting["']/);
    });

    test('distance-label strings live only in syncDistanceLabel', () => {
        for (const file of ['form-controls.js', 'settings.js']) {
            expect(src(file), file).not.toMatch(/One-way distance \(km\)/);
            expect(src(file), file).not.toMatch(/Round-trip distance \(km\)/);
        }
        expect(src('route-options.js')).toMatch(/One-way distance \(km\)/);
        expect(src('route-options.js')).toMatch(/Round-trip distance \(km\)/);
    });
});
