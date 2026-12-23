// Drizzle client factory + schema re-export
import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import * as schema from './schema.js';

// pg waits forever by default, so one stuck lock would hold every pool client and
// hang each later request. Every bound sits under the browser's 20 s abort
// (FETCH_TIMEOUT_MS in net.js): a request fails with a 500, which the client's flush
// worker retries with backoff, instead of running on after the browser has left.
// lock_timeout is the shortest because a lock wait is the case that piles up.
// Migrations open their own connection and are not bound by these.
const POOL_TIMEOUTS = {
  connectionTimeoutMillis: 5_000,
  lock_timeout: 5_000,
  statement_timeout: 15_000,
  idle_in_transaction_session_timeout: 15_000,
};

export function createDb(connectionString: string) {
  const pool = new pg.Pool({ connectionString, ...POOL_TIMEOUTS });
  // An 'error' event nobody listens for kills the process, and a Postgres restart
  // raises one on every connection. pg-pool discards the dead client and the next
  // query opens a fresh one, so logging is all these have to do. Only err.message:
  // pg-pool hangs the whole client off the error object.
  pool.on('error', (err) => console.error('pg pool idle client error:', err.message));
  // pg-pool removes its idle listener for the whole checkout, so a client inside
  // db.transaction has none of its own. This one survives checkout; the query in
  // flight still rejects, which is what fails the transaction.
  pool.on('connect', (client) => {
    client.on('error', (err) => console.error('pg client error:', err.message));
  });
  return drizzle(pool, { schema });
}

export type Db = ReturnType<typeof createDb>;
export { schema };
