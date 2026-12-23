// Pins failSetItem: selected writes throw and store nothing, the rest really land.
import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { failSetItem } from './storage-faults.js';

beforeEach(() => localStorage.clear());
afterEach(() => vi.restoreAllMocks());

describe('failSetItem', () => {
    test('throws a quota error for a selected write and delegates the others', () => {
        const setItem = failSetItem((key, value) => key === 'full' && value.length > 2);

        expect(() => localStorage.setItem('full', 'long')).toThrow(
            expect.objectContaining({ name: 'QuotaExceededError' }),
        );
        localStorage.setItem('full', 'ok');
        localStorage.setItem('other', 'long');

        expect(localStorage.getItem('full')).toBe('ok');
        expect(localStorage.getItem('other')).toBe('long');
        expect(setItem.mock.calls).toEqual([['full', 'long'], ['full', 'ok'], ['other', 'long']]);
    });

    test('throws what makeError returns', () => {
        failSetItem(() => true, () => new Error('disk on fire'));
        expect(() => localStorage.setItem('k', 'v')).toThrow('disk on fire');
    });
});
