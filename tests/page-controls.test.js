// @vitest-environment jsdom
/**
 * page-controls.js wires index.html's static controls. It runs here against the
 * page's real markup with the functions it calls faked, so a button that lost its
 * id, or never got a binding, fails instead of being silently dead.
 */
import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { INDEX_HTML } from './helpers/index-html.js';
import { loadedScripts } from './helpers/loaded-scripts.js';
import { loadScripts, readScript } from './helpers/load.js';

/** Global functions the bindings call: `=> name(` is the only call shape used. */
const calledNames = () => [...new Set(
    [...readScript('page-controls').matchAll(/=> ([A-Za-z_$][\w$]*)\(/g)].map((m) => m[1]))];

let fakes;

beforeEach(() => {
    document.body.innerHTML = new DOMParser().parseFromString(INDEX_HTML, 'text/html').body.innerHTML;
    fakes = Object.fromEntries(calledNames().map((name) => [name, vi.fn()]));
    for (const [name, fake] of Object.entries(fakes)) vi.stubGlobal(name, fake);
    loadScripts('page-controls');
});
afterEach(() => vi.unstubAllGlobals());

/** Every faked call since the last look, as [name, ...args]. */
function calls() {
    const made = Object.entries(fakes).flatMap(([name, fake]) => fake.mock.calls.map((args) => [name, ...args]));
    for (const fake of Object.values(fakes)) fake.mockClear();
    return made;
}
const $ = (selector) => document.querySelector(selector);

describe('page controls', () => {
    test.each([
        ['#prefsBtn', 'openPreferencesModal'],
        ['#overflowBtn', 'toggleOverflowMenu'],
        ['#enableCloudBackupBtn', 'enableCloudBackup'],
        ['#copyBackupLinkBtn', 'copyBackupLink'],
        ['#deleteCloudDataBtn', 'confirmDeleteCloudData'],
        ['#toggleVisitedLayerBtn', 'toggleVisitedLayer'],
        ['#exportVisitsBtn', 'exportVisits'],
        ['#exportGpxBtn', 'exportGPX'],
        ['#exportFitBtn', 'openFITModal'],
        ['#saveLocationBtn', 'toggleSaveLocation'],
        ['#useLocationBtn', 'useMyLocation'],
        ['#generateBtn', 'generateDestination'],
        ['#surpriseBtn', 'surpriseMe'],
        ['[data-step-input="minDistance"][data-step="0.5"]', 'stepNumInput', 'minDistance', 0.5],
        ['[data-step-input="minDistance"][data-step="-0.5"]', 'stepNumInput', 'minDistance', -0.5],
        ['[data-step-input="maxDistance"][data-step="0.5"]', 'stepNumInput', 'maxDistance', 0.5],
        ['[data-step-input="maxDistance"][data-step="-0.5"]', 'stepNumInput', 'maxDistance', -0.5],
        ['[data-step-minutes="5"]', 'stepBudgetMinutes', 5],
        ['[data-step-minutes="-5"]', 'stepBudgetMinutes', -5],
        ['[data-step-spread="-5"]', 'adjustSpread', -5],
        ['[data-step-spread="5"]', 'adjustSpread', 5],
        ['#pickDestBtn', 'togglePickMode'],
        ['#sendToWatchBtn', 'openFITModal'],
        ['#copyRouteLinkBtn', 'copyRouteLink'],
        ['#markVisitedBtn', 'toggleVisited'],
        ['#favoriteBtn', 'toggleFavorite'],
        ['#historyMoreBtn', 'toggleHistoryExpanded'],
        ['#fitCancelBtn', 'closeFITModal'],
        ['#fitDownloadBtn', 'confirmFITExport'],
        ['#prefsDoneBtn', 'closePreferencesModal'],
    ])('a click on %s calls %s', (selector, ...call) => {
        $(selector).click();
        expect(calls()).toEqual([call]);
    });

    test('Import visits opens the file picker, and a picked file is imported', () => {
        const picker = $('#importInput');
        const opened = vi.spyOn(picker, 'click');
        $('#importVisitsBtn').click();
        expect(opened).toHaveBeenCalledTimes(1);

        calls();
        const picked = new Event('change');
        picker.dispatchEvent(picked);
        expect(calls()).toEqual([['importVisits', picked]]);
    });

    test.each([
        ['#fitModal', 'closeFITModal'],
        ['#prefsModal', 'closePreferencesModal'],
    ])('%s closes on its backdrop, not on a click inside the dialog', (selector, close) => {
        $(`${selector} .modal-header`).click();
        $(`${selector} .modal`).click();
        expect(calls()).toEqual([]);
        $(selector).click();
        expect(calls()).toEqual([[close]]);
    });

    test('no button on the page is dead', () => {
        const opened = vi.spyOn($('#importInput'), 'click').mockImplementation(() => {});
        const buttons = [...document.querySelectorAll('button')];
        expect(buttons.length).toBeGreaterThan(25);
        const dead = buttons.filter((button) => {
            opened.mockClear();
            button.click();
            return calls().length + opened.mock.calls.length === 0;
        });
        expect(dead.map((button) => button.outerHTML.slice(0, 120))).toEqual([]);
    });

    // The names resolve only when a control is used, so a rename in the owning
    // script would otherwise leave a dead button and no load-time error.
    test('every function a control calls is defined by a script the page loads', () => {
        const globals = new Set(loadedScripts().flatMap(({ src }) => [
            ...[...src.matchAll(/^(?:async )?function ([\w$]+)\s*\(/gm)].map((m) => m[1]),
            ...[...src.matchAll(/\bglobalThis\.([\w$]+)\s*=(?!=)/g)].map((m) => m[1]),
        ]));
        expect(calledNames()).toEqual(expect.arrayContaining(['generateDestination', 'stepNumInput', 'importVisits']));
        expect(calledNames().filter((name) => !globals.has(name))).toEqual([]);
    });
});
