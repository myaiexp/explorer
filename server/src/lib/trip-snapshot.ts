// Visit and history rows for GET /:username, as JSON text
import { desc, eq, getTableColumns, inArray, sql } from 'drizzle-orm';
import type { PgColumn } from 'drizzle-orm/pg-core';
import type { Db } from '../db.js';
import { schema } from '../db.js';
import { rowsJson } from './rows-json.js';

type TripTable = typeof schema.visits | typeof schema.history;

// Every trip, newest first. Rows outside wholeIds come back with null polylines.
export async function selectTripSection(
  db: Pick<Db, 'select'>,
  table: TripTable,
  username: string,
  wholeIds: string[] | 'all',
): Promise<string> {
  const polyline = (column: PgColumn) =>
    wholeIds === 'all'
      ? sql<string | null>`${column}::text`
      : sql<string | null>`CASE WHEN ${inArray(table.id, wholeIds)} THEN ${column}::text END`;

  const rows = await db
    .select({
      ...getTableColumns(table),
      routeCoords: polyline(table.routeCoords),
      returnRouteCoords: polyline(table.returnRouteCoords),
    })
    .from(table)
    .where(eq(table.username, username))
    .orderBy(desc(table.date), desc(table.id));
  return rowsJson(rows, ['routeCoords', 'returnRouteCoords']);
}
