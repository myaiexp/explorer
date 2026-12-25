/**
 * Tests for toast.js — showToast + showError/showSuccess/showWarning (audit #1266).
 *
 * Loading: toast.js is a non-module browser script; helpers/load.js evaluates it
 * in the current realm and its explicit globalThis assignments expose the helpers.
 *
 * The #notification element is replaced with a recording fake (via a document.getElementById
 * stub) so we capture the EXACT raw style writes / classList toggles / textContent
 * in order — independent of jsdom's color normalization (it rewrites #hex → rgb()).
 * That gives precise per-variant DOM-mutation-set parity with the original three
 * functions. Fake timers pin the hide-timeout duration per variant.
 *
 * Mutation-proof: each variant pins its OWN palette + timeout, so corrupting one
 * variant's config (e.g. swapping the success color into the warning entry) turns
 * only that variant's tests RED.
 */
import { describe, test, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { loadScripts } from './helpers/load.js';
import { INDEX_HTML } from './helpers/index-html.js';

beforeAll(() => {
    loadScripts('toast');
});

// A fake #notification element that records every mutation in order.
// Shared by every toast variant (error / success / warning / showToast default).
function makeFakeNotification() {
    const writes = [];      // ordered [prop, value] style writes
    const classOps = [];    // ordered ['add'|'remove', name] classList ops
    const classSet = new Set();
    const styleTarget = {};
    const style = new Proxy(styleTarget, {
        set(t, prop, value) { writes.push([prop, value]); t[prop] = value; return true; },
        get(t, prop) { return t[prop]; },
    });
    return {
        textContent: undefined,
        style,
        classList: {
            add(name) { classOps.push(['add', name]); classSet.add(name); },
            remove(name) { classOps.push(['remove', name]); classSet.delete(name); },
            contains(name) { return classSet.has(name); },
        },
        _writes: writes,
        _classOps: classOps,
        _active: () => classSet.has('active'),
    };
}

let fakeEl;
let origGetById;

beforeEach(() => {
    vi.useFakeTimers();
    fakeEl = makeFakeNotification();
    origGetById = document.getElementById;
    document.getElementById = (id) => (id === 'notification' ? fakeEl : null);
});

afterEach(() => {
    document.getElementById = origGetById;
    vi.useRealTimers();
});

// Last value written for a style prop (undefined if never written).
const finalStyle = (el, prop) => {
    const hit = [...el._writes].reverse().find(([p]) => p === prop);
    return hit ? hit[1] : undefined;
};

describe('showError', () => {
    test('show: textContent + all three style props "" + active', () => {
        globalThis.showError('boom');
        expect(fakeEl.textContent).toBe('boom');
        expect(finalStyle(fakeEl, 'color')).toBe('');
        expect(finalStyle(fakeEl, 'background')).toBe('');
        expect(finalStyle(fakeEl, 'borderColor')).toBe('');
        expect(fakeEl._active()).toBe(true);
    });

    test('hide after exactly 5000ms; resets NO styles', () => {
        globalThis.showError('boom');
        const writesAtShow = fakeEl._writes.length;
        vi.advanceTimersByTime(4999);
        expect(fakeEl._active()).toBe(true);            // duration boundary
        vi.advanceTimersByTime(1);
        expect(fakeEl._active()).toBe(false);
        expect(fakeEl._writes.length).toBe(writesAtShow); // no reset writes
    });

    test('full ordered mutation set (show; hide removes active only)', () => {
        globalThis.showError('e');
        vi.advanceTimersByTime(5000);
        expect(fakeEl._writes).toEqual([['color', ''], ['background', ''], ['borderColor', '']]);
        expect(fakeEl._classOps).toEqual([['add', 'active'], ['remove', 'active']]);
    });
});

describe('showSuccess', () => {
    test('show: green palette across all three style props + active', () => {
        globalThis.showSuccess('yay');
        expect(fakeEl.textContent).toBe('yay');
        expect(finalStyle(fakeEl, 'color')).toBe('#86efac');
        expect(finalStyle(fakeEl, 'background')).toBe('rgb(37, 61, 46)');
        expect(finalStyle(fakeEl, 'borderColor')).toBe('rgba(34, 197, 94, 0.3)');
        expect(fakeEl._active()).toBe(true);
    });

    test('hide after exactly 4000ms; resets all three styles to ""', () => {
        globalThis.showSuccess('yay');
        vi.advanceTimersByTime(3999);
        expect(fakeEl._active()).toBe(true);            // duration boundary
        vi.advanceTimersByTime(1);
        expect(fakeEl._active()).toBe(false);
        expect(finalStyle(fakeEl, 'color')).toBe('');
        expect(finalStyle(fakeEl, 'background')).toBe('');
        expect(finalStyle(fakeEl, 'borderColor')).toBe('');
    });

    test('full ordered mutation set (show palette then reset all)', () => {
        globalThis.showSuccess('y');
        vi.advanceTimersByTime(4000);
        expect(fakeEl._writes).toEqual([
            ['color', '#86efac'],
            ['background', 'rgb(37, 61, 46)'],
            ['borderColor', 'rgba(34, 197, 94, 0.3)'],
            ['color', ''],
            ['background', ''],
            ['borderColor', ''],
        ]);
        expect(fakeEl._classOps).toEqual([['add', 'active'], ['remove', 'active']]);
    });
});

describe('showWarning', () => {
    test('show: amber palette across all three style props + active', () => {
        globalThis.showWarning('careful');
        expect(fakeEl.textContent).toBe('careful');
        expect(finalStyle(fakeEl, 'color')).toBe('#fcd34d');
        expect(finalStyle(fakeEl, 'background')).toBe('rgb(68, 55, 33)');
        expect(finalStyle(fakeEl, 'borderColor')).toBe('rgba(245, 158, 11, 0.3)');
        expect(fakeEl._active()).toBe(true);
    });

    test('hide after exactly 5000ms; resets all three styles to ""', () => {
        globalThis.showWarning('careful');
        vi.advanceTimersByTime(4999);
        expect(fakeEl._active()).toBe(true);            // duration boundary
        vi.advanceTimersByTime(1);
        expect(fakeEl._active()).toBe(false);
        expect(finalStyle(fakeEl, 'color')).toBe('');
        expect(finalStyle(fakeEl, 'background')).toBe('');
        expect(finalStyle(fakeEl, 'borderColor')).toBe('');
    });

    test('full ordered mutation set (show palette then reset all)', () => {
        globalThis.showWarning('w');
        vi.advanceTimersByTime(5000);
        expect(fakeEl._writes).toEqual([
            ['color', '#fcd34d'],
            ['background', 'rgb(68, 55, 33)'],
            ['borderColor', 'rgba(245, 158, 11, 0.3)'],
            ['color', ''],
            ['background', ''],
            ['borderColor', ''],
        ]);
        expect(fakeEl._classOps).toEqual([['add', 'active'], ['remove', 'active']]);
    });
});

describe('showToast', () => {
    test('defaults to the error variant when opts omitted', () => {
        globalThis.showToast('default');
        expect(fakeEl.textContent).toBe('default');
        expect(finalStyle(fakeEl, 'color')).toBe('');
        expect(finalStyle(fakeEl, 'background')).toBe('');
        expect(finalStyle(fakeEl, 'borderColor')).toBe('');
        expect(fakeEl._active()).toBe(true);
        vi.advanceTimersByTime(5000);
        expect(fakeEl._active()).toBe(false);
    });

    test('explicit success variant matches the showSuccess palette', () => {
        globalThis.showToast('s', { variant: 'success' });
        expect(finalStyle(fakeEl, 'color')).toBe('#86efac');
        expect(finalStyle(fakeEl, 'background')).toBe('rgb(37, 61, 46)');
        expect(finalStyle(fakeEl, 'borderColor')).toBe('rgba(34, 197, 94, 0.3)');
    });

    test('explicit warning variant matches the showWarning palette', () => {
        globalThis.showToast('w', { variant: 'warning' });
        expect(finalStyle(fakeEl, 'color')).toBe('#fcd34d');
        expect(finalStyle(fakeEl, 'background')).toBe('rgb(68, 55, 33)');
        expect(finalStyle(fakeEl, 'borderColor')).toBe('rgba(245, 158, 11, 0.3)');
    });
});

describe('a toast shown while another is still up', () => {
    test('stays for its own full duration, not the first one\'s', () => {
        globalThis.showWarning('a');
        vi.advanceTimersByTime(4000);
        globalThis.showError('b');
        vi.advanceTimersByTime(4999);                   // past a's 5000ms mark
        expect(fakeEl._active()).toBe(true);
        expect(fakeEl.textContent).toBe('b');
        vi.advanceTimersByTime(1);
        expect(fakeEl._active()).toBe(false);
    });

    test('keeps its own palette when the first one would have expired', () => {
        globalThis.showSuccess('a');
        vi.advanceTimersByTime(3000);
        globalThis.showWarning('b');
        vi.advanceTimersByTime(1000);                   // a's 4000ms mark
        expect(fakeEl.style.color).toBe('#fcd34d');
        expect(fakeEl.style.background).toBe('rgb(68, 55, 33)');
        expect(fakeEl.style.borderColor).toBe('rgba(245, 158, 11, 0.3)');
    });

    test('an error carries nothing over from a success palette', () => {
        globalThis.showSuccess('a');
        vi.advanceTimersByTime(1000);
        globalThis.showError('b');
        expect(fakeEl.style.color).toBe('');
        expect(fakeEl.style.background).toBe('');
        expect(fakeEl.style.borderColor).toBe('');
    });
});

// The browser paints between tasks, so of two toasts shown in one task only the
// last would ever be on screen.
describe('toasts shown in the same task', () => {
    test('are shown together, each for its own time', () => {
        globalThis.showError('Storage is full.');
        globalThis.showWarning('Mostly water.');
        expect(fakeEl.textContent).toBe('Storage is full. Mostly water.');
        vi.advanceTimersByTime(9999);                   // 5000 + 5000
        expect(fakeEl._active()).toBe(true);
        vi.advanceTimersByTime(1);
        expect(fakeEl._active()).toBe(false);
    });

    test.each([
        ['showError', 'showWarning', ''],
        ['showWarning', 'showError', ''],
        ['showSuccess', 'showWarning', '#fcd34d'],
        ['showWarning', 'showSuccess', '#fcd34d'],
        ['showSuccess', 'showError', ''],
    ])('%s then %s takes the look of the more serious one', (first, second, color) => {
        globalThis[first]('a');
        globalThis[second]('b');
        expect(fakeEl.style.color).toBe(color);
    });

    test('an awaited step between them does not split them', async () => {
        globalThis.showWarning('a');
        await Promise.resolve();
        globalThis.showWarning('b');
        expect(fakeEl.textContent).toBe('a b');
    });

    test('the same message twice is shown once', () => {
        globalThis.showError('Storage is full.');
        globalThis.showError('Storage is full.');
        expect(fakeEl.textContent).toBe('Storage is full.');
        vi.advanceTimersByTime(5000);
        expect(fakeEl._active()).toBe(false);
    });

    test('a toast from a later task replaces them', () => {
        globalThis.showError('a');
        globalThis.showWarning('b');
        vi.advanceTimersByTime(1);
        globalThis.showSuccess('c');
        expect(fakeEl.textContent).toBe('c');
        vi.advanceTimersByTime(4000);
        expect(fakeEl._active()).toBe(false);
    });

    test('a toast taken down in between is not brought back', () => {
        globalThis.showError('a');
        fakeEl.classList.remove('active');
        globalThis.showWarning('b');
        expect(fakeEl.textContent).toBe('b');
    });
});

// The panel scrolls and is 45vh tall on a phone, so a toast inside it is off screen
// for a build started from the Generate button. The map area never scrolls.
describe('where the toast sits on the page', () => {
    test('over the map, outside every scrolling container', () => {
        const page = new DOMParser().parseFromString(INDEX_HTML, 'text/html');
        const toast = page.getElementById('notification');
        expect(toast.closest('.panel')).toBeNull();
        expect(toast.parentElement.className).toBe('map-area');
        // Leaflet owns #map's children.
        expect(toast.closest('#map')).toBeNull();
    });
});
