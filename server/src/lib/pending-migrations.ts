// Reads the migrations drizzle-kit would apply next, each scanned for destructive DDL.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { findDestructiveDdl } from './destructive-ddl.js';
import { selectPending, type PendingMigration } from './migrate-guard.js';

interface JournalEntry {
  when: number;
  tag: string;
}

/**
 * `migrationsDir` is drizzle's `out` directory; `applied` is lastAppliedWhen()'s answer.
 * An unreadable journal or .sql file throws: a migration nobody scanned must not pass
 * for a clean one.
 */
export function readPendingMigrations(
  migrationsDir: string,
  applied: number | null,
): PendingMigration[] {
  const journal = JSON.parse(
    readFileSync(join(migrationsDir, 'meta', '_journal.json'), 'utf8'),
  ) as { entries: JournalEntry[] };
  return selectPending(journal.entries, applied).map(({ tag }) => ({
    tag,
    findings: findDestructiveDdl(readFileSync(join(migrationsDir, `${tag}.sql`), 'utf8')),
  }));
}
