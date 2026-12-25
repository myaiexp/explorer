// @vitest-environment jsdom
/**
 * Tests for spread-control.js's controls — slider/stepper debounce and re-arm
 * while a build owns the app.
 */

import { describe, test, expect, vi } from 'vitest';
import { loadScripts } from './helpers/load.js';
import {
    installSpreadControlSuite, baseSession, clearRouteLines, buildRouteForMode,
} from './helpers/spread-control-suite.js';

installSpreadControlSuite();

function fireSlider() {
    document.getElementById('spreadSlider').dispatchEvent(new Event('input'));
}

describe('slider input', () => {
    test('no session → no schedule', async () => {
        fireSlider();
        await vi.advanceTimersByTimeAsync(2000);
        expect(buildRouteForMode).not.toHaveBeenCalled();
        expect(clearRouteLines).not.toHaveBeenCalled();
    });

    test('coalesces rapid input into one reroute after the 400ms debounce', async () => {
        setCurrentSession(baseSession());
        fireSlider();
        fireSlider();
        fireSlider();
        await vi.advanceTimersByTimeAsync(399);
        expect(buildRouteForMode).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(buildRouteForMode).toHaveBeenCalledTimes(1);
    });
});

describe('runSpreadReroute retry while building', () => {
    test('input while a build owns the app re-arms after 400ms and runs once the mutex clears', async () => {
        setCurrentSession(baseSession());
        const held = Promise.withResolvers();
        const build = withLoading(async () => { await held.promise; });

        fireSlider();
        await vi.advanceTimersByTimeAsync(400); // debounce → sees isBuilding, re-arms
        expect(buildRouteForMode).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(400); // retry, still building, re-arms again
        expect(buildRouteForMode).not.toHaveBeenCalled();

        held.resolve();
        await build;
        expect(isBuilding()).toBe(false);

        await vi.advanceTimersByTimeAsync(400);
        expect(buildRouteForMode).toHaveBeenCalledTimes(1);
    });
});

describe('adjustSpread', () => {
    test('clamps to 0–100 and still moves the slider with no session (no reroute)', async () => {
        const slider = document.getElementById('spreadSlider');
        slider.value = '5';
        adjustSpread(-10);
        expect(slider.value).toBe('0');
        slider.value = '95';
        adjustSpread(10);
        expect(slider.value).toBe('100');
        await vi.advanceTimersByTimeAsync(2000);
        expect(buildRouteForMode).not.toHaveBeenCalled();
    });

    test.each([
        ['with no route on screen', () => null],
        ['with a route on screen', () => baseSession()],
    ])('saves the new spread %s', (_label, makeSession) => {
        localStorage.clear();
        globalThis.readTripMode = () => 'round';
        loadScripts('settings');
        initSettingsListeners();
        setCurrentSession(makeSession());

        adjustSpread(5);

        expect(JSON.parse(localStorage.getItem('walk_settings'))?.spread).toBe('55');
    });

    test('with a session, reroutes after the 200ms stepper debounce', async () => {
        setCurrentSession(baseSession());
        adjustSpread(5);
        expect(document.getElementById('spreadSlider').value).toBe('55');
        await vi.advanceTimersByTimeAsync(199);
        expect(buildRouteForMode).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(buildRouteForMode).toHaveBeenCalledTimes(1);
    });
});
