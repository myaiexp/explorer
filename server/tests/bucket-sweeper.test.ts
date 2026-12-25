// startBucketSweeper ticks sweepStaleBuckets. That the API process starts it is
// pinned in entry.test.ts.
// Tests keep calling sweepStaleBuckets() directly; the one case that starts
// the interval stops it afterwards so it is not left running.
import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  resetRateLimiter,
  sweepStaleBuckets,
  startBucketSweeper,
  stopBucketSweeper,
} from '../src/middleware/rate-limit.js';
import { write } from './rate-limit-harness.js';

const WINDOW_MS = 60_000;

describe('startBucketSweeper', () => {
  beforeEach(() => {
    resetRateLimiter();
    stopBucketSweeper();
  });

  afterEach(() => {
    stopBucketSweeper();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  test('default interval is 5 minutes, unref\'d, and a second call is a no-op', () => {
    const unref = vi.fn();
    const spy = vi.spyOn(globalThis, 'setInterval').mockReturnValue({ unref } as unknown as ReturnType<typeof setInterval>);

    startBucketSweeper();
    startBucketSweeper();

    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith(expect.any(Function), 5 * 60_000);
    expect(unref).toHaveBeenCalledOnce();
    spy.mockRestore();
  });

  test('interval callback runs sweepStaleBuckets', async () => {
    vi.useFakeTimers();
    await write('staleuser', '203.0.113.10');

    startBucketSweeper(WINDOW_MS);
    vi.advanceTimersByTime(2 * WINDOW_MS);

    // Sweeper already dropped the idle username + IP buckets; a follow-up
    // sweep finds nothing left.
    expect(sweepStaleBuckets()).toBe(0);
  });
});
