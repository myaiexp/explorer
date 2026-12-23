// A temporary drizzle migrations directory: one additive migration, then one destructive.
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const ADDITIVE = {
  tag: '0000_add_note',
  when: 100,
  sql: 'ALTER TABLE "visits" ADD COLUMN "note" text;\n',
};
export const DESTRUCTIVE = {
  tag: '0001_drop_note',
  when: 200,
  sql: '-- note is unused\nALTER TABLE "visits" DROP COLUMN "note";\n',
};

/** The caller removes the returned directory. */
export function writeMigrationsDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'wander-migrations-'));
  const migrations = [ADDITIVE, DESTRUCTIVE];
  mkdirSync(join(dir, 'meta'));
  writeFileSync(
    join(dir, 'meta', '_journal.json'),
    JSON.stringify({ entries: migrations.map(({ tag, when }, idx) => ({ idx, when, tag })) }),
  );
  for (const m of migrations) writeFileSync(join(dir, `${m.tag}.sql`), m.sql);
  return dir;
}
