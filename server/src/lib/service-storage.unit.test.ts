// Unit tests for the service-wide storage ceiling — caching, logging, failures.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_SERVICE_BYTES, MAX_SOURCE_BYTES, MAX_STORED_BYTES, SERVICE_SIZE_TTL_MS } from './limits.js';
import { createServiceStorage } from './service-storage.js';

function sizedDb(bytes: unknown) {
  const db = { bytes, execute: vi.fn(async () => ({ rows: [{ bytes: db.bytes }] })) };
  return db;
}

let logged: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  vi.useFakeTimers();
  logged = vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('createServiceStorage', () => {
  it('is full only above the ceiling, reading the bigint pg returns as text', async () => {
    expect(await createServiceStorage(sizedDb(String(MAX_SERVICE_BYTES))).isFull()).toBe(false);
    expect(await createServiceStorage(sizedDb(String(MAX_SERVICE_BYTES + 1))).isFull()).toBe(true);
  });

  it('takes many full sources to fill, and one account fits inside a source', () => {
    expect(MAX_SERVICE_BYTES).toBeGreaterThanOrEqual(16 * MAX_SOURCE_BYTES);
    expect(MAX_SOURCE_BYTES).toBeGreaterThanOrEqual(MAX_STORED_BYTES);
  });

  it('measures once for concurrent callers and again after the TTL', async () => {
    const db = sizedDb('10');
    const storage = createServiceStorage(db, { maxBytes: 100 });
    await Promise.all([storage.isFull(), storage.isFull(), storage.isFull()]);
    expect(db.execute).toHaveBeenCalledTimes(1);

    db.bytes = '101';
    expect(await storage.isFull()).toBe(false);
    vi.advanceTimersByTime(SERVICE_SIZE_TTL_MS);
    expect(await storage.isFull()).toBe(true);
    expect(db.execute).toHaveBeenCalledTimes(2);
  });

  it('logs once when the ceiling is passed and again only after it has recovered', async () => {
    const db = sizedDb('101');
    const storage = createServiceStorage(db, { maxBytes: 100 });
    const measure = async (bytes: string) => {
      db.bytes = bytes;
      vi.advanceTimersByTime(SERVICE_SIZE_TTL_MS);
      await storage.isFull();
    };
    await measure('101');
    await measure('102');
    expect(logged).toHaveBeenCalledTimes(1);
    expect(String(logged.mock.calls[0][0])).toMatch(/101.*100/);

    await measure('50');
    await measure('103');
    expect(logged).toHaveBeenCalledTimes(2);
  });

  it('rejects when the size cannot be read, and measures again on the next call', async () => {
    const db = sizedDb('10');
    db.execute.mockRejectedValueOnce(new Error('connection lost'));
    const storage = createServiceStorage(db);
    await expect(storage.isFull()).rejects.toThrow('connection lost');
    expect(await storage.isFull()).toBe(false);
  });

  it('rejects a reply without a usable size instead of reading it as empty', async () => {
    await expect(createServiceStorage(sizedDb(undefined)).isFull()).rejects.toThrow(/size/);
  });
});
