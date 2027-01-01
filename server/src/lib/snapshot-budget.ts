// Which rows GET /:username returns whole: the newest of each section, as far as one
// byte budget reaches.
import { sql } from 'drizzle-orm';
import type { Db } from '../db.js';
import { SECTIONS } from './cloud-sections.js';
import { GET_GEOMETRY_KEEP, GET_SNAPSHOT_MAX_BYTES } from './limits.js';
import { resultRows } from './result-rows.js';

// The sections with a jsonb column. Saved locations have none to leave out.
const BUDGETED = ['visits', 'history', 'favorites'] as const;
type BudgetedSection = (typeof BUDGETED)[number];

// Row ids per section, or 'all' for `?geometry=full`.
export type WholeRows = Record<BudgetedSection, string[]> | 'all';

// Sizes are measured in Postgres, so a row that does not fit never reaches Node. The
// sections take turns, newest first, so one with large rows cannot use up the budget
// before the others get their newest. A row that does not fit is passed over and
// smaller ones after it can still be taken.
export async function selectWholeRows(
  db: Pick<Db, 'execute'>,
  username: string,
): Promise<WholeRows> {
  // The inner select takes the table's own name because rowBytes refers to it. Its
  // LIMIT comes first so that only the newest rows are decompressed and measured.
  const newest = BUDGETED.map((name) => {
    const { table, sortColumn, rowBytes } = SECTIONS[name];
    return sql`
      SELECT ${name}::text AS section, ${table.id} AS id, ${rowBytes} AS bytes,
             row_number() OVER (ORDER BY ${sortColumn} DESC, ${table.id} DESC) AS turn
      FROM (
        SELECT * FROM ${table} WHERE ${table.username} = ${username}
        ORDER BY ${sortColumn} DESC, ${table.id} DESC LIMIT ${GET_GEOMETRY_KEEP}
      ) AS ${table}`;
  });
  const rows = resultRows<{ section: BudgetedSection; id: string; bytes: unknown }>(
    await db.execute(sql`${sql.join(newest, sql` UNION ALL `)} ORDER BY turn, section`),
  );

  const whole: Record<BudgetedSection, string[]> = { visits: [], history: [], favorites: [] };
  let left = GET_SNAPSHOT_MAX_BYTES;
  for (const { section, id, bytes } of rows) {
    if (Number(bytes) > left) continue;
    left -= Number(bytes);
    whole[section].push(id);
  }
  return whole;
}
