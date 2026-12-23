// CLI shim behind `pnpm db:migrate` — guard, then drizzle-kit migrate.
//
// Every decision is in src/lib, where it is tested: the policy in migrate-guard.ts +
// destructive-ddl.ts, which tree this is in main-checkout.ts, how far the database has
// been migrated in last-applied-migration.ts. This file reads the journal, opens the
// connection, and hands off to the real binary. The server build deliberately calls
// `pnpm drizzle-kit migrate` instead of coming through here — it migrates the main
// checkout right after deploy's push, which is the exact case this guard exists to
// route work TO, and a node shim in that path could only ever wedge a deploy.
//
// Ported from helm's scripts/db-migrate.ts.
//
// Usage: pnpm db:migrate [--force] [drizzle-kit args…]
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import pg from 'pg';
import drizzleConfig from '../drizzle.config.js';
import { findDestructiveDdl } from '../src/lib/destructive-ddl.js';
import { lastAppliedWhen } from '../src/lib/last-applied-migration.js';
import { isMainCheckout } from '../src/lib/main-checkout.js';
import {
  decideMigrate,
  renderRefusal,
  selectPending,
  type PendingMigration,
} from '../src/lib/migrate-guard.js';

const SERVER_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

interface JournalEntry {
  idx: number;
  when: number;
  tag: string;
}

async function readLastApplied(url: string): Promise<number | null> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    return await lastAppliedWhen(client);
  } finally {
    await client.end();
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const force = argv.includes('--force');
  const passthrough = argv.filter((a) => a !== '--force');

  // The same DSN drizzle-kit itself will use — imported rather than re-derived, so the
  // guard can never inspect a different database than the one about to be migrated.
  const url = (drizzleConfig as { dbCredentials?: { url?: string } }).dbCredentials?.url;
  if (!url) {
    console.error('✖  drizzle.config.ts exposes no dbCredentials.url — cannot check pending migrations.');
    process.exit(1);
  }

  const journal = JSON.parse(
    readFileSync(join(SERVER_ROOT, 'drizzle', 'meta', '_journal.json'), 'utf8'),
  ) as { entries: JournalEntry[] };

  let applied: number | null;
  try {
    applied = await readLastApplied(url);
  } catch (err) {
    console.error(`✖  Could not read drizzle.__drizzle_migrations: ${(err as Error).message}`);
    console.error('   drizzle-kit would fail on the same connection. Fix it, or bypass with --force.');
    process.exit(1);
    return;
  }

  const pending: PendingMigration[] = selectPending(journal.entries, applied).map((e) => ({
    tag: e.tag,
    findings: findDestructiveDdl(
      readFileSync(join(SERVER_ROOT, 'drizzle', `${e.tag}.sql`), 'utf8'),
    ),
  }));

  const mainCheckout = isMainCheckout(SERVER_ROOT);
  const verdict = decideMigrate({ mainCheckout, pending, force });
  if (verdict.action === 'refuse') {
    console.error(renderRefusal(verdict.offenders, { mainCheckout }));
    process.exit(1);
  }

  const run = spawnSync(join(SERVER_ROOT, 'node_modules', '.bin', 'drizzle-kit'), ['migrate', ...passthrough], {
    cwd: SERVER_ROOT,
    stdio: 'inherit',
  });
  process.exit(run.status ?? 1);
}

main().catch((err) => {
  console.error(`✖  db:migrate failed: ${(err as Error).message}`);
  process.exit(1);
});
