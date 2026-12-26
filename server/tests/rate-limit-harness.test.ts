// Pins the rate-limit harness: a budget spent by the wrong replies fails the test.
import { describe, expect, test } from 'vitest';
import { countStatus, spendBudget } from './rate-limit-harness.js';

// Answers the given statuses in order.
const replying = (...statuses: number[]) => (i: number) => new Response(null, { status: statuses[i]! });

describe('spendBudget', () => {
  test('sends exactly `count` requests, in order', async () => {
    const sent: number[] = [];
    await spendBudget(3, (i) => {
      sent.push(i);
      return new Response(null, { status: 204 });
    }, 204);
    expect(sent).toEqual([0, 1, 2]);
  });

  test('fails on the filling request that answered something else', async () => {
    await expect(spendBudget(3, replying(204, 400, 204), 204)).rejects.toThrow(/request 2 of 3/);
  });
});

test('countStatus counts only the replies with the given status', async () => {
  expect(await countStatus(4, replying(204, 429, 204, 400), 204)).toBe(2);
});
