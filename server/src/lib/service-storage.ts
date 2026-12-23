// The service-wide storage ceiling — is the whole database past its budget?
import { sql, type SQLWrapper } from 'drizzle-orm';
import { MAX_SERVICE_BYTES, SERVICE_SIZE_TTL_MS } from './limits.js';
import { resultRows } from './result-rows.js';

export const SERVICE_FULL_ERROR = 'Cloud backup storage is full';

export interface ServiceStorage {
  // Rejects when the size cannot be read, so a caller never takes "unknown" for "room left".
  isFull(): Promise<boolean>;
}

type Executor = { execute: (query: SQLWrapper) => PromiseLike<unknown> };

// Call isFull() before opening a transaction, never inside one: it takes a pool
// client of its own, and a pool full of transactions each waiting for a second
// client would stall until they time out.
export function createServiceStorage(
  db: Executor,
  { maxBytes = MAX_SERVICE_BYTES }: { maxBytes?: number } = {},
): ServiceStorage {
  let measured: { at: number; full: Promise<boolean> } | undefined;
  let wasFull = false;

  // The size on disk rather than a sum of row sizes: it includes indexes, dead rows
  // and account rows, and Postgres reads it from file sizes without scanning a table.
  async function measure(): Promise<boolean> {
    const result = await db.execute(sql`SELECT pg_database_size(current_database()) AS bytes`);
    const bytes = Number(resultRows<{ bytes?: unknown }>(result)[0]?.bytes);
    if (!Number.isFinite(bytes)) throw new Error('Could not read the database size');
    const full = bytes > maxBytes;
    if (full && !wasFull) {
      console.error(
        `Storage ceiling passed: database is ${bytes} bytes, budget ${maxBytes}. ` +
          'Refusing new accounts and growing writes.',
      );
    }
    wasFull = full;
    return full;
  }

  return {
    isFull() {
      const now = Date.now();
      if (measured && now - measured.at < SERVICE_SIZE_TTL_MS) return measured.full;
      const current = { at: now, full: measure() };
      measured = current;
      // A failed read is not kept; the caller still sees the rejection.
      current.full.catch(() => {
        if (measured === current) measured = undefined;
      });
      return current.full;
    },
  };
}
