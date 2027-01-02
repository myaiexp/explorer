// Runs a `pnpm` script from server/scripts as the command line does, with no database.
// Each script reads server/.env, which names the database with the real accounts, and then
// migrates, serves or drops a database. The decisions are tested in src/lib; the
// scripts-*.test.ts suites pin that each script acts on the answer it was given. dotenv,
// pg and the migrator are mocked for whichever suite imports this file, so the suite must
// import its script dynamically.
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, vi } from 'vitest';

export const SERVER_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
/** The database the mocked server/.env names. */
export const ENV_URL = 'postgresql://nobody@127.0.0.1:1/real';
/** Already in the environment, as a Helm session exports another project's. */
export const AMBIENT_URL = 'postgresql://nobody@127.0.0.1:1/ambient';

const mocks = vi.hoisted(() => ({
  events: [] as string[],
  query: vi.fn(),
  migrate: vi.fn(),
}));

/** Everything done to a database, in order. A suite may push its own steps. */
export const events = mocks.events;
/** Answers every query on a mocked connection. */
export const query = mocks.query;
/** Called with the migrator's options. */
export const migrate = mocks.migrate;

vi.mock('dotenv/config', () => ({}));
vi.mock('dotenv', () => ({ config: () => ({ parsed: { DATABASE_URL: ENV_URL } }) }));
vi.mock('pg', () => {
  class Connection {
    url: string;
    constructor({ connectionString }: { connectionString: string }) {
      this.url = connectionString;
      mocks.events.push(`open ${this.url}`);
    }
    async connect() {}
    async query(sql: string) {
      mocks.events.push(sql);
      return mocks.query(sql);
    }
    async end() {
      mocks.events.push(`close ${this.url}`);
    }
  }
  return { default: { Pool: Connection, Client: Connection } };
});
vi.mock('drizzle-orm/node-postgres/migrator', () => ({
  migrate: async (db: { $client: { url: string } }, opts: { migrationsFolder: string }) => {
    mocks.events.push(`migrate ${db.$client.url}`);
    await mocks.migrate(opts);
  },
}));

const argvBefore = process.argv;

beforeEach(() => {
  // Each test runs the script's top level again.
  vi.resetModules();
  vi.resetAllMocks();
  events.length = 0;
  vi.stubEnv('DATABASE_URL', AMBIENT_URL);
  vi.stubEnv('TEST_DATABASE_URL', undefined);
  vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  process.argv = argvBefore;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

export function setArgs(args: string[]): void {
  process.argv = ['node', 'script', ...args];
}

/** The scripts call main() without exporting its promise, so their exit is waited for. */
export async function exited(code: number): Promise<void> {
  await vi.waitFor(() => expect(process.exit).toHaveBeenCalledExactlyOnceWith(code));
}
