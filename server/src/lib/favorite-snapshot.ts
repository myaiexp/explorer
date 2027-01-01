// Favorites rows for GET /:username, as JSON text
import { desc, eq, getTableColumns, inArray, sql } from 'drizzle-orm';
import type { Db } from '../db.js';
import { schema } from '../db.js';
import { FAVORITE_LIGHT_KEYS } from './limits.js';
import { rowsJson } from './rows-json.js';
import { MAX_NAME_LEN } from './validate-fields.js';

// A light payload: the bookmark keys, where they hold a scalar no longer than a place
// name may be. Payload values are not validated, so without that test a bookmark key
// could carry the whole 512 KB. jsonb_each reads the payload once; `payload->key` would
// decompress it again for every key.
const LIGHT_PAYLOAD_SQL = sql`COALESCE((
  SELECT jsonb_object_agg(key, value) FROM jsonb_each(${schema.favorites.payload})
  WHERE key IN ${[...FAVORITE_LIGHT_KEYS]}
    AND jsonb_typeof(value) IN ('string', 'number', 'boolean')
    AND length(value #>> '{}') <= ${MAX_NAME_LEN}
), '{}')::text`;

// Every favorite, newest first. Rows outside wholeIds come back with a light payload.
export async function selectFavoriteSection(
  db: Pick<Db, 'select'>,
  username: string,
  wholeIds: string[] | 'all',
): Promise<string> {
  const { id, payload, updatedAt } = schema.favorites;
  const rows = await db
    .select({
      ...getTableColumns(schema.favorites),
      payload:
        wholeIds === 'all'
          ? sql<string>`${payload}::text`
          : sql<string>`CASE WHEN ${inArray(id, wholeIds)} THEN ${payload}::text ELSE ${LIGHT_PAYLOAD_SQL} END`,
    })
    .from(schema.favorites)
    .where(eq(schema.favorites.username, username))
    .orderBy(desc(updatedAt), desc(id));
  return rowsJson(rows, ['payload']);
}
