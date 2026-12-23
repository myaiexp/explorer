// Stored-bytes estimate for GET /:username ?geometry=full and the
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

// Uncompressed bytes of every text and jsonb column the account stores, which is
// also what GET would serialize under `?geometry=full`. jsonb is measured as
// Postgres prints it, larger than compact JSON.stringify (spaces, key order).
export async function estimateStoredSnapshotBytes(
  db: Executor,
  username: string,
): Promise<number> {
  const sums = Object.values(SECTIONS).map(
    ({ table, rowBytes }) => sql`COALESCE((
      SELECT SUM(${rowBytes}) FROM ${table} WHERE ${table.username} = ${username}
    ), 0)`,
  );
  return bytesFrom(await db.execute(sql`SELECT ${sql.join(sums, sql` + `)} AS bytes`));
}

// Stored bytes of one existing row, 0 if it is missing. Used so a PUT update is
// charged the delta, not the whole new payload on top of the old one.
export async function estimateRowStoredBytes(
  db: Executor,
  table: PgTable,
  username: string,
  id: string,
): Promise<number> {
  const section = sectionForTable(table);
  return bytesFrom(
    await db.execute(sql`
      SELECT ${section.rowBytes} AS bytes FROM ${section.table}
      WHERE ${section.table.username} = ${username} AND ${section.table.id} = ${id}
    `),
  );
}

// Postgres jsonb::text is not JSON.stringify: it puts a space after ',' and ':' and
// writes numbers without an exponent (1e308 is 309 digits). Compact JSON
// under-counts a coordinate array by about a tenth, which makes the 32 MiB cap soft.
//
// These count bytes and never build that text: a 5 MB import of tiny exponents
// prints as hundreds of MB, more than this process may use.
const textBytes = (text: string) => Buffer.byteLength(text, 'utf8');

// JS prints an exponent only from 1e21 up and below 1e-6, so the digits (17 at
// most) never straddle the decimal point once it is written out.
function numberBytes(value: number): number {
  const text = String(value);
  const e = text.indexOf('e');
  if (e === -1) return text.length;
  const sign = value < 0 ? 1 : 0;
  // '1.25e-7' has a two-digit fraction; '1e-7' has no point and no fraction.
  const fraction = Math.max(0, e - sign - 2);
  const power = Number(text.slice(e + 1));
  // Below 1: '0.', then -power - 1 zeros, then the digits. Above: power + 1 digits.
  return sign + (power < 0 ? 2 - power + fraction : power + 1);
}

// The brackets, and ', ' between members.
const wrapperBytes = (members: number) => 2 + 2 * Math.max(0, members - 1);

// null for a value JSON.stringify leaves out of an object.
function jsonbBytes(value: unknown): number | null {
  if (value === null) return 4;
  if (typeof value === 'number') return numberBytes(value);
  if (typeof value === 'string' || typeof value === 'boolean') return textBytes(JSON.stringify(value));
  if (typeof value !== 'object') return null;
  if (Array.isArray(value)) {
    return value.reduce<number>((sum, el) => sum + (jsonbBytes(el) ?? 4), wrapperBytes(value.length));
  }
  let members = 0;
  let sum = 0;
  // One call per child: a second one doubles the work at every nesting level,
  // which lets a payload of a hundred bytes block the event loop.
  for (const [key, child] of Object.entries(value)) {
    const bytes = jsonbBytes(child);
    if (bytes === null) continue;
    members++;
    sum += textBytes(JSON.stringify(key)) + 2 + bytes;
  }
  return sum + wrapperBytes(members);
}

export function storedJsonbBytes(value: unknown): number {
  // A missing column is SQL NULL, and COALESCE(octet_length(NULL), 0) is 0 —
  // not the 4 bytes of a JSON null literal stored inside a document.
  if (value === undefined || value === null) return 0;
  return jsonbBytes(value) ?? 0;
}

function storedTextBytes(value: unknown): number {
  return typeof value === 'string' ? textBytes(value) : 0;
}

// The same fields rowBytes measures in SQL, counted on a row not yet written.
export function incomingStoredBytes(table: PgTable, row: object): number {
  const values = row as Record<string, unknown>;
  return sectionForTable(table).countedFields.reduce(
    (total, { field, jsonb }) =>
      total + (jsonb ? storedJsonbBytes(values[field]) : storedTextBytes(values[field])),
    0,
  );
}

// True when a write grows the stored bytes AND the result would sit above the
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
