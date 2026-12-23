// Stored-JSONB size estimate for GET /:username ?geometry=full and the
// per-account write budget.
import { sql, type SQLWrapper } from 'drizzle-orm';
import type { PgTable } from 'drizzle-orm/pg-core';
import { SECTIONS, sectionForTable } from './cloud-sections.js';
import { MAX_STORED_BYTES } from './limits.js';
import { resultRows } from './result-rows.js';

// drizzle `db` and `tx` both expose execute(); this is the overlap so the PUT
// transaction can reuse the same estimator under the account-row lock.
type Executor = { execute: (query: SQLWrapper) => PromiseLike<unknown> };

function bytesFrom(result: unknown): number {
  const bytes = resultRows<{ bytes?: unknown }>(result)[0]?.bytes;
  const n = typeof bytes === 'number' ? bytes : Number(bytes);
  return Number.isFinite(n) ? n : 0;
}

// Uncompressed JSON-text bytes of the fat columns GET would serialize under
// `?geometry=full`. This is the on-disk text, which is larger than compact
// JSON.stringify (spaces, key order). Sections without jsonb are not scanned.
export async function estimateStoredSnapshotBytes(
  db: Executor,
  username: string,
): Promise<number> {
  const sums = Object.values(SECTIONS)
    .filter((s) => s.jsonbFields.length > 0)
    .map(
      ({ table, rowBytes }) => sql`COALESCE((
        SELECT SUM(${rowBytes}) FROM ${table} WHERE ${table.username} = ${username}
      ), 0)`,
    );
  return bytesFrom(await db.execute(sql`SELECT ${sql.join(sums, sql` + `)} AS bytes`));
}

// Stored jsonb bytes of one existing row. 0 if the row is missing or the
// section has no jsonb (saved_locations). Used so a PUT update is charged the
// delta, not the whole new payload on top of the old one.
export async function estimateRowStoredBytes(
  db: Executor,
  table: PgTable,
  username: string,
  id: string,
): Promise<number> {
  const section = sectionForTable(table);
  if (section.jsonbFields.length === 0) return 0;
  return bytesFrom(
    await db.execute(sql`
      SELECT ${section.rowBytes} AS bytes FROM ${section.table}
      WHERE ${section.table.username} = ${username} AND ${section.table.id} = ${id}
    `),
  );
}

// Postgres jsonb::text is not JSON.stringify. It inserts a space after ',' and
// ':', and orders object keys by byte length then memcmp. Compact JSON
// under-counts a coordinate array by about a tenth, which makes the 32 MiB
// cap soft. null/undefined/unserializable → 0, matching COALESCE(octet_length(...), 0).
function cmpJsonbKey(a: string, b: string): number {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return ab.length - bb.length;
  return Buffer.compare(ab, bb);
}

function jsonbText(value: unknown): string | null {
  if (value === undefined || typeof value === 'function' || typeof value === 'symbol') return null;
  if (value === null) return 'null';
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    const parts = value.map((el) => jsonbText(el) ?? 'null');
    return `[${parts.join(', ')}]`;
  }
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const parts: string[] = [];
    // One call per child: a second one doubles the work at every nesting level,
    // which lets a payload of a hundred bytes block the event loop.
    for (const key of Object.keys(obj).sort(cmpJsonbKey)) {
      const text = jsonbText(obj[key]);
      if (text !== null) parts.push(`${JSON.stringify(key)}: ${text}`);
    }
    return `{${parts.join(', ')}}`;
  }
  return null;
}

export function storedJsonbBytes(value: unknown): number {
  // A missing column is SQL NULL, and COALESCE(octet_length(NULL), 0) is 0 —
  // not the 4 bytes of a JSON null literal stored inside a document.
  if (value === undefined || value === null) return 0;
  const text = jsonbText(value);
  if (text === null) return 0;
  return Buffer.byteLength(text, 'utf8');
}

// The same fields rowBytes measures in SQL, counted on a row not yet written.
export function incomingJsonbBytes(table: PgTable, row: object): number {
  const values = row as Record<string, unknown>;
  return sectionForTable(table).jsonbFields.reduce(
    (total, field) => total + storedJsonbBytes(values[field]),
    0,
  );
}

// True when a write grows stored jsonb AND the result would sit above the
// per-account budget. Shrinks and no-ops pass even if the account is already
// over (so a legacy fill can still be repaired). Exact equality is allowed.
// `budget` defaults to MAX_STORED_BYTES. Import passes a smaller one in tests:
// the body cap sits under the production quota, so a live POST cannot reach it.
export function wouldExceedStoredBudget(
  incomingBytes: number,
  currentBytes = 0,
  oldRowBytes = 0,
  budget = MAX_STORED_BYTES,
): boolean {
  const projected = currentBytes - oldRowBytes + incomingBytes;
  return projected > budget && incomingBytes > oldRowBytes;
}
