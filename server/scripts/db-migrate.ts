// CLI shim behind `pnpm db:migrate` — guard, then drizzle-kit migrate.
//
// The sequence and every decision in it are in src/lib, where they are tested, starting
// from guarded-migrate.ts. This file supplies the real database, the real migrations
// directory and the real drizzle-kit binary. The server build deliberately calls
// `pnpm drizzle-kit migrate` instead of coming through here — it migrates the main
// checkout right after deploy's push, which is the exact case this guard exists to
// route work TO, and a node shim in that path could only ever wedge a deploy.
//
// Ported from helm's scripts/db-migrate.ts.
//
// Usage: pnpm db:migrate [--force] [drizzle-kit args…]
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import pg from 'pg';
import drizzleConfig from '../drizzle.config.js';
import { guardedMigrate } from '../src/lib/guarded-migrate.js';
import { lastAppliedWhen } from '../src/lib/last-applied-migration.js';
import { isMainCheckout } from '../src/lib/main-checkout.js';

const SERVER_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

async function readLastApplied(url: string): Promise<number | null> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    return await lastAppliedWhen(client);
  } finally {
    await client.end();
  }
}

function launchDrizzleKit(args: string[]): number {
  const run = spawnSync(join(SERVER_ROOT, 'node_modules', '.bin', 'drizzle-kit'), ['migrate', ...args], {
    cwd: SERVER_ROOT,
    stdio: 'inherit',
  });
  return run.status ?? 1;
}

async function main(): Promise<number> {
  // The same DSN drizzle-kit itself will use — imported rather than re-derived, so the
  // guard can never inspect a different database than the one about to be migrated.
  const url = (drizzleConfig as { dbCredentials?: { url?: string } }).dbCredentials?.url;
  if (!url) {
    console.error('✖  drizzle.config.ts exposes no dbCredentials.url — cannot check pending migrations.');
    return 1;
  }

  return guardedMigrate(process.argv.slice(2), {
    migrationsDir: join(SERVER_ROOT, 'drizzle'),
    mainCheckout: isMainCheckout(SERVER_ROOT),
    readLastApplied: () => readLastApplied(url),
    launch: launchDrizzleKit,
    printError: (text) => console.error(text),
  });
}

main().then(
  (status) => process.exit(status),
  (err) => {
    console.error(`✖  db:migrate failed: ${(err as Error).message}`);
    process.exit(1);
  },
);
