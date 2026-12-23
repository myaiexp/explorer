// Bulk-import route — replace all four cloud-backup sections atomically.
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { eq, sql } from 'drizzle-orm';
import type { PgTable, PgColumn, PgInsertValue } from 'drizzle-orm/pg-core';
import type { Db } from '../db.js';
import { schema } from '../db.js';
import { isObject, isArray, type AnyRecord } from '../lib/type-guards.js';
import {
  MAX_IMPORT_BODY_BYTES,
  MAX_ROWS_PER_SECTION,
  MAX_SOURCE_BYTES,
  MAX_STORED_BYTES,
} from '../lib/limits.js';
import { ARCHIVE_SECTIONS } from '../lib/cloud-sections.js';
import {
  incomingStoredBytes,
  wouldExceedStoredBudget,
} from '../lib/snapshot-size.js';
import { createServiceStorage, type ServiceStorage } from '../lib/service-storage.js';
import { accountDiskBytes, refuseGrowthWithoutRoom, StorageRefusal } from '../lib/source-storage.js';
import { accountAuth } from '../middleware/auth.js';
import { ipWriteRateLimit, usernameWriteRateLimit, writeVolumeLimit } from '../middleware/rate-limit.js';
import {
  validateTripRow,
  validateVisitRow,
  validateFavoriteRow,
  validateSavedLocationRow,
  type RowResult,
} from '../lib/validate-rows.js';

// The four import tables share only the columns this route touches: a username
// owner (delete key) — enough to drive the generic replace transaction below.
type UserTable = PgTable & { username: PgColumn };

// Rows per INSERT. Postgres takes at most 65,535 bind parameters per statement and a
// visit uses 16, so a section at MAX_ROWS_PER_SECTION does not fit in one; drizzle
// also overflows the call stack building a statement that large.
const INSERT_CHUNK_ROWS = 1_000;

// Collapse a { error } row-validator into the bulk-import shape: non-object or
// invalid → null. Every section adapter is the same three steps over a shared
// validator (lib/validate-rows.ts): guard the row is an object, delegate with
// the row's own `id` as identity (per-row PUT uses the path id instead), and
// map any { error } to null. `nullOnError` names that once, so a fifth section
// is a one-liner. One wrapper per section, all `import*Row`; history is the
// trip shape (no poiCategory) so it reuses importTripRow. Coordinate-shape
// validation lives inside validateTripRow, so the import loops need no
// assertRouteCoords try/catch.
function nullOnError<T>(
  validate: (id: unknown, username: string, body: AnyRecord) => RowResult<T>,
): (row: unknown, username: string) => T | null {
  return (row, username) => {
    if (!isObject(row)) return null;
    const res = validate(row.id, username, row);
    return 'error' in res ? null : res.row;
  };
}

export const importTripRow = nullOnError(validateTripRow);
export const importVisitRow = nullOnError(validateVisitRow);
export const importFavoriteRow = nullOnError(validateFavoriteRow);
export const importSavedLocationRow = nullOnError(validateSavedLocationRow);

export function importRoutes(
  db: Db,
  opts: { maxStoredBytes?: number; maxSourceBytes?: number; storage?: ServiceStorage } = {},
): Hono {
  // Production leaves this unset. Tests pass a tiny cap: MAX_IMPORT_BODY_BYTES
  // is below MAX_STORED_BYTES, so a live POST cannot carry enough data to
  // trip the quota below.
  const maxStoredBytes = opts.maxStoredBytes ?? MAX_STORED_BYTES;
  const maxSourceBytes = opts.maxSourceBytes ?? MAX_SOURCE_BYTES;
  const storage = opts.storage ?? createServiceStorage(db);
  const app = new Hono();

  // Reject oversized bodies before c.req.json() buffers them.
  // Larger than the per-row PUT cap because a full-account backup is four
  // sections; still hard-bounded so memory can't grow with attacker intent.
  const importBodyLimit = bodyLimit({
    maxSize: MAX_IMPORT_BODY_BYTES,
    onError: (c) => c.json({ error: 'Request body too large' }, 413),
  });

  // POST /:username/import — replace all four sections atomically. Auth (token)
  // confirms account ownership. IP write cap runs first (bounds probing);
  // the per-username cap runs after auth so a wrong token can't lock the owner.
  app.post(
    '/:username/import',
    ipWriteRateLimit(),
    accountAuth(db),
    usernameWriteRateLimit(),
    importBodyLimit,
    writeVolumeLimit(),
    async (c) => {
    const username = c.req.param('username')!;

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON body' }, 400);
    }

    if (!isObject(body)) {
      return c.json({ error: 'Body must be an object' }, 400);
    }

    // Wire names, not the singular error-message words in `sections` below.
    // ARCHIVE_SECTIONS is the server copy; the client mirror is DATA_SECTIONS.
    const knownKeys = new Set<string>(ARCHIVE_SECTIONS);
    for (const key of Object.keys(body)) {
      if (!knownKeys.has(key)) {
        return c.json({ error: `Unknown section: ${key}` }, 400);
      }
    }

    const rawVisits = body.visits ?? [];
    const rawFavorites = body.favorites ?? [];
    const rawSavedLocations = body.savedLocations ?? [];
    const rawHistory = body.history ?? [];

    if (!isArray(rawVisits) || !isArray(rawFavorites) || !isArray(rawSavedLocations) || !isArray(rawHistory)) {
      return c.json({ error: 'Each section must be an array' }, 400);
    }

    // One descriptor per section: the error key for a bad row, its table, the
    // raw rows to validate, and the adapter that turns a raw row into an insert
    // row (or null to reject). This single list drives both the validate loop
    // and the replace transaction, so the 400 shape and the delete/insert
    // structure each live in exactly one place.
    const sections: Array<{
      key: string;
      table: UserTable;
      raw: unknown[];
      validate: (row: unknown, username: string) => object | null;
    }> = [
      { key: 'visit', table: schema.visits, raw: rawVisits, validate: importVisitRow },
      { key: 'favorite', table: schema.favorites, raw: rawFavorites, validate: importFavoriteRow },
      { key: 'savedLocation', table: schema.savedLocations, raw: rawSavedLocations, validate: importSavedLocationRow },
      { key: 'history', table: schema.history, raw: rawHistory, validate: importTripRow },
    ];

    // Validate every row up front — a single bad row 400s before any write.
    // Also reject duplicate ids within a section: the composite PK (username, id)
    // would abort the insert with an opaque 500 otherwise.
    // Per-section row cap — same MAX_ROWS_PER_SECTION
    // as the per-row PUT insert gate — rejects huge arrays before we allocate
    // the validated-row buffers; routeCoords length is already capped inside
    // validateTripRow → assertRouteCoords.
    const collected: Array<{ table: UserTable; rows: object[] }> = [];
    for (const { key, table, raw, validate } of sections) {
      if (raw.length > MAX_ROWS_PER_SECTION) {
        return c.json(
          { error: `${key} section exceeds maximum of ${MAX_ROWS_PER_SECTION} rows` },
          400
        );
      }
      const rows: object[] = [];
      const seenIds = new Set<string>();
      for (const row of raw) {
        const validated = validate(row, username);
        if (!validated) return c.json({ error: `Invalid ${key} row` }, 400);
        const id = (validated as { id?: unknown }).id;
        if (typeof id === 'string') {
          if (seenIds.has(id)) {
            return c.json({ error: `Duplicate ${key} id: ${id}` }, 400);
          }
          seenIds.add(id);
        }
        rows.push(validated);
      }
      collected.push({ table, rows });
    }

    // Per-account stored-bytes budget. Import replaces every
    // section, so charge the incoming bytes only — the rows it deletes are not
    // added on top. wouldExceedStoredBudget's current and old-row arguments
    // stay 0 for that reason; the cap is the argument tests override.
    let incomingBytes = 0;
    for (const { table, rows } of collected) {
      for (const row of rows) incomingBytes += incomingStoredBytes(table, row);
    }
    if (wouldExceedStoredBudget(incomingBytes, 0, 0, maxStoredBytes)) {
      return c.json(
        { error: `import exceeds maximum stored size of ${maxStoredBytes} bytes` },
        400,
      );
    }

    // Read before the transaction: isFull() takes a pool client of its own.
    const serviceFull = await storage.isFull();

    // Atomic replace: wipe all four sections, then re-insert (same table order).
    // The generic row type is opaque to TS at this boundary, hence the cast.
    // The account-row lock is the one section PUTs take: without it a simultaneous
    // import or PUT commits rows this DELETE cannot see, past the caps checked above.
    const refusal = await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT 1 FROM accounts WHERE username = ${username} FOR UPDATE`);
      const before = await accountDiskBytes(tx, username);
      for (const { table } of collected) {
        await tx.delete(table).where(eq(table.username, username));
      }
      for (const { table, rows } of collected) {
        for (let i = 0; i < rows.length; i += INSERT_CHUNK_ROWS) {
          const chunk = rows.slice(i, i + INSERT_CHUNK_ROWS);
          await tx.insert(table).values(chunk as PgInsertValue<UserTable>[]);
        }
      }
      const after = await accountDiskBytes(tx, username);
      await refuseGrowthWithoutRoom(tx, username, { before, after }, { serviceFull, maxSourceBytes });
      return null;
    }).catch((err: unknown) => {
      if (err instanceof StorageRefusal) return err;
      throw err;
    });
    if (refusal) return c.json({ error: refusal.message }, refusal.status);

    return new Response(null, { status: 204 });
  });

  return app;
}
