// CLI shim behind `pnpm dev` — the API under tsx watch, on a database of its own.
//
// server/.env names the database with the real accounts, so the server gets a `_dev`
// sibling instead (src/lib/dev-target.ts), brought to the newest migration first. Not
// wander_test: the suite truncates that one, and a dev server writing to it would fail
// another session's run.
//
// The URL is read from .env alone. A DATABASE_URL already in the environment is ignored,
// because a Helm session exports one that belongs to another project.
//
// Usage: pnpm dev [--env-database]
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from 'dotenv';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';
import { dbNameOf } from '../src/lib/db-url.js';
import { devTarget } from '../src/lib/dev-target.js';
import { errorCodes } from '../src/lib/error-codes.js';

const SERVER_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const NO_SUCH_DATABASE = '3D000';

async function migrateToHead(url: string): Promise<void> {
  const pool = new pg.Pool({ connectionString: url });
  try {
    await migrate(drizzle(pool), { migrationsFolder: join(SERVER_ROOT, 'drizzle') });
  } catch (err) {
    if (!errorCodes(err).includes(NO_SUCH_DATABASE)) throw err;
    const name = dbNameOf(url);
    throw new Error(`Database "${name}" does not exist here. Create it once with: createdb -O wander ${name}`);
  } finally {
    await pool.end();
  }
}

async function main(): Promise<void> {
  const env = config({ path: join(SERVER_ROOT, '.env'), processEnv: {}, quiet: true }).parsed ?? {};
  const { url, isolated } = devTarget(process.argv.slice(2), env.DATABASE_URL);
  if (isolated) await migrateToHead(url);
  else console.warn(`⚠  Using the database in server/.env ("${dbNameOf(url)}"): it holds real accounts.`);
  console.log(`Dev server on database "${dbNameOf(url)}".`);

  const child = spawn(join(SERVER_ROOT, 'node_modules', '.bin', 'tsx'), ['watch', 'src/index.ts'], {
    cwd: SERVER_ROOT,
    stdio: 'inherit',
    env: { ...process.env, DATABASE_URL: url },
  });
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => child.kill(signal));
  child.on('exit', (code) => process.exit(code ?? 1));
}

main().catch((err: unknown) => {
  console.error(`✖  pnpm dev failed: ${(err as Error).message}`);
  process.exit(1);
});
