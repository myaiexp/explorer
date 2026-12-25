// Which database `pnpm dev` opens. Pure — no I/O.
import { dbNameOf, withDbSuffix } from './db-url.js';

// The database .env names holds real accounts: production on the VPS, a nightly copy
// of it on a session host.
const ENV_DATABASE_FLAG = '--env-database';

export interface DevTarget {
  url: string;
  /** True for the `_dev` database, which the dev script may migrate freely. */
  isolated: boolean;
}

export function devTarget(argv: string[], envUrl: string | undefined): DevTarget {
  const unknown = argv.filter((arg) => arg !== ENV_DATABASE_FLAG);
  if (unknown.length > 0) {
    throw new Error(`Unknown argument ${unknown.join(' ')} — pnpm dev takes only ${ENV_DATABASE_FLAG}.`);
  }
  if (!envUrl) throw new Error('server/.env sets no DATABASE_URL.');
  if (!dbNameOf(envUrl)) throw new Error("server/.env's DATABASE_URL names no database.");
  if (argv.length > 0) return { url: envUrl, isolated: false };
  return { url: withDbSuffix(envUrl, '_dev'), isolated: true };
}
