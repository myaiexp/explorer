// The service-wide storage ceiling — is the whole database past its budget, or getting close?
import { sql, type SQLWrapper } from 'drizzle-orm';
import { SECTIONS } from './cloud-sections.js';
import { MAX_SERVICE_BYTES, SERVICE_SIZE_TTL_MS, SERVICE_WARN_BYTES } from './limits.js';
import { resultRows } from './result-rows.js';

export const SERVICE_FULL_ERROR = 'Cloud backup storage is full';

export interface ServiceStorage {
  // Rejects when the size cannot be read, so a caller never takes "unknown" for "room left".
  isFull(): Promise<boolean>;
}

type Executor = { execute: (query: SQLWrapper) => PromiseLike<unknown> };

// The size on disk rather than a sum of row sizes: it includes indexes, dead rows
// and account rows, and Postgres reads it from file sizes without scanning a table.
export async function databaseBytes(db: Executor): Promise<number> {
  const result = await db.execute(sql`SELECT pg_database_size(current_database()) AS bytes`);
  const bytes = Number(resultRows<{ bytes?: unknown }>(result)[0]?.bytes);
  if (!Number.isFinite(bytes)) throw new Error('Could not read the database size');
  return bytes;
}

// For the scheduled check, which runs outside the service. Over the warning size it
// first rebuilds the section tables' indexes: importing many rows and then few leaves
// index pages nearly empty, which Postgres never merges and no account is charged for.
// Entries of rows deleted since the oldest transaction still open in any database of the
// cluster survive the rebuild; the next scheduled check gets them.
//
// Plain REINDEX, not CONCURRENTLY: it blocks writes to a table for the seconds it takes,
// but the pool's timeouts can cancel it and leave nothing behind, where a cancelled
// concurrent rebuild leaves an invalid index that still takes space.
export async function checkStorage(
  db: Executor,
  warnBytes = SERVICE_WARN_BYTES,
): Promise<{ ok: boolean; message: string }> {
  let bytes = await databaseBytes(db);
  if (bytes > warnBytes) {
    for (const { table } of Object.values(SECTIONS)) await db.execute(sql`REINDEX TABLE ${table}`);
    bytes = await databaseBytes(db);
  }
  return {
    ok: bytes <= warnBytes,
    message:
      `Database is ${bytes} bytes: warning at ${warnBytes}, ` +
      `new accounts and growing writes refused past ${MAX_SERVICE_BYTES}`,
  };
}

// Call isFull() before opening a transaction, never inside one: it takes a pool
// client of its own, and a pool full of transactions each waiting for a second
// client would stall until they time out.
export function createServiceStorage(
  db: Executor,
  { maxBytes = MAX_SERVICE_BYTES }: { maxBytes?: number } = {},
): ServiceStorage {
  let measured: { at: number; full: Promise<boolean> } | undefined;
  let wasFull = false;

  async function measure(): Promise<boolean> {
    const bytes = await databaseBytes(db);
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
