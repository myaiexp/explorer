// @vitest-environment node
// The record of oversized areas itself: what one mark does to the others.
// too-big-area.test.ts covers how lookups use it.
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { isKnownTooBig, markTooBig, tooBigMarks } from '../src/too-big.js';

const HOUR_MS = 60 * 60_000;

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

test('marking an area keeps the others marked, and drops those whose hour is over', () => {
    markTooBig('helsinki');
    vi.advanceTimersByTime(HOUR_MS / 2);
    markTooBig('tampere');
    expect([isKnownTooBig('helsinki'), isKnownTooBig('tampere')]).toEqual([true, true]);

    vi.advanceTimersByTime(HOUR_MS / 2);
    markTooBig('turku');
    expect(isKnownTooBig('helsinki')).toBe(false);
    expect(isKnownTooBig('tampere')).toBe(true);
    expect(tooBigMarks()).toBe(2);
});
