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

    // Smart routing is no longer a checkbox — #smartRouting does not exist in
    // PANEL_HTML at all (removed along with the toggle). This is the landmine-1
    // regression test: readRouteBuildOptions must not throw `null.checked`.
    test('round-trip + winter on, spread from the slider — no #smartRouting element in the DOM', () => {
        expect(document.getElementById('smartRouting')).toBeNull();
        setModes({ winter: true, maxKm: '12.5', spread: '100' });
        expect(readRouteBuildOptions('round')).toEqual({
            tripMode: 'round',
            winterMode: true,
            maxKm: 12.5,
            spread: computeSpreadParams(100),
            degraded: false,
            avoidBacktracking: false,
        });
        expect(readRouteBuildOptions('round')).not.toHaveProperty('smartRouting');
    });

    test('readRouteBuildOptions reports degraded when the latch is live', () => {
        globalThis.isSelfHostedDown = vi.fn(() => true);
        expect(readRouteBuildOptions('round').degraded).toBe(true);
    });

    test('readRouteBuildOptions reports degraded false when self-hosted is healthy', () => {
        globalThis.isSelfHostedDown = vi.fn(() => false);
        expect(readRouteBuildOptions('round').degraded).toBe(false);
    });

    // The dispatch flag is gone. A round trip is a junction loop unless
    // degraded, and one-way never is — neither mode exposes a switch that
    // could turn the junction loop off.
    test('neither trip mode exposes a smartRouting flag', () => {
        expect(readRouteBuildOptions('round')).not.toHaveProperty('smartRouting');
        const opts = readRouteBuildOptions('one-way');
        expect(opts.tripMode).toBe('one-way');
        expect(opts).not.toHaveProperty('smartRouting');
        // Dest-pool winter filtering is independent of loop shape, so the
        // helper does not re-gate winterMode on one-way.
        setModes({ winter: true });
        expect(readRouteBuildOptions('one-way').winterMode).toBe(true);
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

    test('callers do not re-read smartRouting / winterMode from the DOM', () => {
        for (const file of ['route-restore.js', 'spread-control.js', 'generate.js']) {
            expect(src(file), file).not.toMatch(/getElementById\('smartRouting'\)/);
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

    // Smart routing's toggle is gone entirely — route-options.js itself must not
    // read a #smartRouting element either (there is none left in index.html).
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
