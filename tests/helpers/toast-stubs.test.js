// Pins installToastStubs: all three variants recorded, fresh logs per call, globals put back after the test.
import { describe, test, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { installToastStubs } from './toast-stubs.js';

const VARIANTS = ['showError', 'showWarning', 'showSuccess'];

describe('installToastStubs', () => {
    test('records each variant in its own array, in call order', () => {
        const toasts = installToastStubs();
        globalThis.showError('e1');
        globalThis.showWarning('w');
        globalThis.showSuccess('s');
        globalThis.showError('e2');
        expect(toasts).toEqual({ errors: ['e1', 'e2'], warnings: ['w'], successes: ['s'] });
    });

    test('a second install starts empty and leaves the first log alone', () => {
        const first = installToastStubs();
        globalThis.showError('one');
        const second = installToastStubs();
        globalThis.showError('two');
        expect(first.errors).toEqual(['one']);
        expect(second.errors).toEqual(['two']);
    });
});

// Tests in a file run in order: the first one installs, the next sees what is left.
describe('cleanup when nothing was installed before', () => {
    test('installs, twice, inside the test', () => {
        installToastStubs();
        installToastStubs();
        for (const name of VARIANTS) expect(globalThis[name]).toBeTypeOf('function');
    });

    test('the next test finds no toast globals', () => {
        for (const name of VARIANTS) expect(name in globalThis).toBe(false);
    });
});

describe('cleanup over a real implementation', () => {
    const real = () => {};
    beforeAll(() => { globalThis.showError = real; });
    afterAll(() => { delete globalThis.showError; });

    describe('installed from beforeEach', () => {
        beforeEach(() => { installToastStubs(); });

        test('the stub replaces it during the test', () => {
            expect(globalThis.showError).not.toBe(real);
        });
    });

    test('the next test gets the real one back', () => {
        expect(globalThis.showError).toBe(real);
        expect('showWarning' in globalThis).toBe(false);
    });
});
