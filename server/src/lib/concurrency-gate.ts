// Runs at most maxConcurrent tasks at once; the next maxWaiting wait their turn in
// order, and anything past that is refused.

export class GateFull extends Error {
  constructor() {
    super('Too many requests are waiting');
    this.name = 'GateFull';
  }
}

export interface GateLimits {
  maxConcurrent: number;
  maxWaiting: number;
}

export function createGate({ maxConcurrent, maxWaiting }: GateLimits) {
  let running = 0;
  const waiting: Array<() => void> = [];

  return async function run<T>(task: () => Promise<T>): Promise<T> {
    if (running < maxConcurrent) {
      running++;
    } else {
      if (waiting.length >= maxWaiting) throw new GateFull();
      // The finishing task hands over its place, so `running` does not change.
      await new Promise<void>((resolve) => waiting.push(resolve));
    }
    try {
      return await task();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else running--;
    }
  };
}
