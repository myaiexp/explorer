// The JSON body of GET /:username — all four sections, read from one database snapshot
import { eq } from 'drizzle-orm';
import type { Db } from '../db.js';
import { schema } from '../db.js';
import type { ArchiveSection } from './cloud-sections.js';
import { selectFavoriteSection } from './favorite-snapshot.js';
import { GET_SNAPSHOT_MAX_BYTES } from './limits.js';
import { rowsJson } from './rows-json.js';
import { selectWholeRows } from './snapshot-budget.js';
import { estimateStoredSnapshotBytes } from './snapshot-size.js';
import { selectTripSection } from './trip-snapshot.js';

// null when `fullGeometry` asks for more than GET_SNAPSHOT_MAX_BYTES. Repeatable read,
// so a write landing after the sizes were measured cannot swap in larger rows.
export function accountSnapshotJson(
  db: Db,
  username: string,
  fullGeometry: boolean,
): Promise<string | null> {
  return db.transaction(async (tx) => {
    if (fullGeometry && (await estimateStoredSnapshotBytes(tx, username)) > GET_SNAPSHOT_MAX_BYTES) {
      return null;
    }
    const whole = fullGeometry ? 'all' : await selectWholeRows(tx, username);
    const wholeIn = (section: 'visits' | 'history' | 'favorites') =>
      whole === 'all' ? whole : whole[section];

    const sections: Record<ArchiveSection, string> = {
      visits: await selectTripSection(tx, schema.visits, username, wholeIn('visits')),
      favorites: await selectFavoriteSection(tx, username, wholeIn('favorites')),
      savedLocations: rowsJson(
        await tx.select().from(schema.savedLocations).where(eq(schema.savedLocations.username, username)),
      ),
      history: await selectTripSection(tx, schema.history, username, wholeIn('history')),
    };
    return `{${Object.entries(sections).map(([name, rows]) => `"${name}":${rows}`).join(',')}}`;
  }, { isolationLevel: 'repeatable read', accessMode: 'read only' });
}
