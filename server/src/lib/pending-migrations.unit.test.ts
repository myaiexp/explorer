// readPendingMigrations against a real migrations directory laid out as drizzle-kit writes it.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { ADDITIVE, DESTRUCTIVE, writeMigrationsDir } from './migrations-test-fixtures.js';
import { readPendingMigrations } from './pending-migrations.js';

let dir: string;
beforeEach(() => {
  dir = writeMigrationsDir();
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('readPendingMigrations', () => {
  it("attaches each file's own findings to its own tag", () => {
    expect(readPendingMigrations(dir, null)).toEqual([
      { tag: ADDITIVE.tag, findings: [] },
      { tag: DESTRUCTIVE.tag, findings: [expect.objectContaining({ kind: 'DROP COLUMN', line: 2 })] },
    ]);
  });

  it('returns only the migrations newer than the last applied one', () => {
    expect(readPendingMigrations(dir, ADDITIVE.when).map((m) => m.tag)).toEqual([DESTRUCTIVE.tag]);
    expect(readPendingMigrations(dir, DESTRUCTIVE.when)).toEqual([]);
  });

  it('throws when a pending .sql file is missing, rather than reporting it clean', () => {
    rmSync(join(dir, `${DESTRUCTIVE.tag}.sql`));
    expect(() => readPendingMigrations(dir, null)).toThrow(/ENOENT/);
  });
});
