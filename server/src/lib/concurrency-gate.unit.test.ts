// Unit tests for the concurrency gate — order, limits, and release after a failure.
import { describe, test, expect } from 'vitest';
import { createGate, GateFull } from './concurrency-gate.js';

// A task that records its start and ends when told to.
function manualTasks() {
  const started: number[] = [];
  const finish: Array<() => void> = [];
  const task = (n: number) => () => {
    started.push(n);
    return new Promise<number>((resolve) => { finish[n] = () => resolve(n); });
  };
  return { started, finish, task };
}

describe('createGate', () => {
  test('runs up to the limit at once and starts the waiting tasks in order', async () => {
    const gate = createGate({ maxConcurrent: 2, maxWaiting: 5 });
    const { started, finish, task } = manualTasks();
    const runs = [0, 1, 2, 3].map((n) => gate(task(n)));
    expect(started).toEqual([0, 1]);

    finish[1]!();
    await runs[1];
    await Promise.resolve();
    expect(started).toEqual([0, 1, 2]);

    finish[0]!();
    finish[2]!();
    await Promise.all([runs[0], runs[2]]);
    await Promise.resolve();
    finish[3]!();
    expect(await Promise.all(runs)).toEqual([0, 1, 2, 3]);
  });

  test('refuses a task once the waiting line is full, without running it', async () => {
    const gate = createGate({ maxConcurrent: 1, maxWaiting: 1 });
    const { started, finish, task } = manualTasks();
    const first = gate(task(0));
    const second = gate(task(1));
    await expect(gate(task(2))).rejects.toBeInstanceOf(GateFull);
    finish[0]!();
    await first;
    await Promise.resolve();
    finish[1]!();
    await second;
    expect(started).toEqual([0, 1]);
  });

  test('a task that throws gives its place back', async () => {
    const gate = createGate({ maxConcurrent: 1, maxWaiting: 0 });
    await expect(gate(async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    expect(await gate(async () => 'ok')).toBe('ok');
  });
});
