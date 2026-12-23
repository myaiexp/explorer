// Disk use of one row, one account, and all accounts created from one network, plus
// the refusal a write rolls back with when its growth has no room.
import { and, eq, inArray, sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import { QueryBuilder, type PgTable } from 'drizzle-orm/pg-core';
import { schema } from '../db.js';
import { SECTIONS, sectionForTable, type SectionDescriptor } from './cloud-sections.js';
import { resultRows } from './result-rows.js';
import { SERVICE_FULL_ERROR } from './service-storage.js';

export const SOURCE_FULL_ERROR = 'Backups created from this network have used up their storage';

type Executor = { execute: (query: SQLWrapper) => PromiseLike<unknown> };

// What a row takes besides its text and jsonb columns: tuple headers, fixed-width
// columns, and its primary-key entry. That entry repeats the id, and out-of-order
// inserts leave index pages about half empty, so it is charged at twice its length.
// tests/source-storage.test.ts compares the total with the real size of each table.
const ROW_OVERHEAD_BYTES = 256;
const ID_COPIES = 2;

const chargedBytes = ({ table, rowDiskBytes }: SectionDescriptor): SQL =>
  sql`${rowDiskBytes} + ${ID_COPIES}::int * octet_length(${table.id}) + ${ROW_OVERHEAD_BYTES}::int`;

async function sumBytes(db: Executor, sums: SQL[]): Promise<number> {
  const result = await db.execute(sql`SELECT ${sql.join(sums, sql` + `)} AS bytes`);
  const bytes = Number(resultRows<{ bytes?: unknown }>(result)[0]?.bytes);
  // Never read "unknown" as "nothing stored".
  if (!Number.isFinite(bytes)) throw new Error('Could not read the storage used');
  return bytes;
}

const sumOver = (section: SectionDescriptor, where: SQL | undefined): SQL =>
  sql`COALESCE((SELECT SUM(${chargedBytes(section)}) FROM ${section.table} WHERE ${where}), 0)`;

// 0 when the row does not exist.
export function rowDiskBytes(
  db: Executor,
  table: PgTable,
  username: string,
  id: string,
): Promise<number> {
  const section = sectionForTable(table);
  const row = and(eq(section.table.username, username), eq(section.table.id, id));
  return sumBytes(db, [sumOver(section, row)]);
}

export function accountDiskBytes(db: Executor, username: string): Promise<number> {
  return sumBytes(
    db,
    Object.values(SECTIONS).map((s) => sumOver(s, eq(s.table.username, username))),
  );
}

// Every account that shares `username`'s accounts.ip_source, itself included.
export function sourceDiskBytes(db: Executor, username: string): Promise<number> {
  const { accounts } = schema;
  const qb = new QueryBuilder();
  const source = qb
    .select({ ipSource: accounts.ipSource })
    .from(accounts)
    .where(eq(accounts.username, username));
  const sharing = qb
    .select({ username: accounts.username })
    .from(accounts)
    .where(eq(accounts.ipSource, sql`(${source})`));
  return sumBytes(
    db,
    Object.values(SECTIONS).map((s) => sumOver(s, inArray(s.table.username, sharing))),
  );
}

// Thrown inside a transaction, so the write it refuses is rolled back.
export class StorageRefusal extends Error {
  constructor(
    readonly status: 409 | 507,
    message: string,
  ) {
    super(message);
  }
}

// Call after the write, in its transaction, with the disk bytes of what it replaced
// and of what it left. Only the stored size tells growth: compression and the jsonb
// format put it anywhere from far below the JSON text to several times above it.
//
// No lock spans a source's accounts, because it would let one source hold every pool
// client. Writes running at the same moment can each pass and overshoot by their size.
export async function refuseGrowthWithoutRoom(
  tx: Executor,
  username: string,
  { before, after }: { before: number; after: number },
  { serviceFull, maxSourceBytes }: { serviceFull: boolean; maxSourceBytes: number },
): Promise<void> {
  if (after <= before) return;
  if (serviceFull) throw new StorageRefusal(507, SERVICE_FULL_ERROR);
  if ((await sourceDiskBytes(tx, username)) > maxSourceBytes) {
    throw new StorageRefusal(409, SOURCE_FULL_ERROR);
  }
}
