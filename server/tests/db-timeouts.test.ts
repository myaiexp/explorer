// @vitest-environment node
// A lock nobody releases must cost each request a bounded wait, not the whole API:
// without timeouts the blocked queries hold every pool client and later requests
// queue behind them forever.
import { afterAll, beforeAll, describe, test, expect, vi } from 'vitest';
import pg from 'pg';
import { createApp } from '../src/app.js';
import { createDb } from '../src/db.js';
import { resolveTestDatabaseUrl } from './test-db.js';

const url = resolveTestDatabaseUrl();
// The browser aborts at 20 s; vitest's 5 s default is shorter than the real waits.
const CLIENT_ABORT_MS = 20_000;

// Concurrent, each on its own pool, so the suite pays for one real wait, not two.
describe.concurrent('createDb timeouts', () => {
  const lockedDb = createDb(url);
  const busyDb = createDb(url);
  const locker = new pg.Pool({ connectionString: url });
  let logged: ReturnType<typeof vi.spyOn>;

  beforeAll(() => {
    // Hono logs the error behind each 500.
    logged = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterAll(async () => {
    logged.mockRestore();
    await Promise.all([lockedDb.$client.end(), busyDb.$client.end(), locker.end()]);
  });

  test('every connection bounds lock waits, statements and idle transactions', async () => {
    const { rows } = await lockedDb.$client.query(`
      select current_setting('lock_timeout') as lock,
             current_setting('statement_timeout') as statement,
             current_setting('idle_in_transaction_session_timeout') as idle`);
    expect(rows[0]).toEqual({ lock: '5s', statement: '15s', idle: '15s' });
  });

  test('a request blocked on a table lock fails before the browser gives up, then recovers', async () => {
    const app = createApp(lockedDb);
    const read = () =>
      app.request('/api/nobody-here-1', { headers: { Authorization: 'Bearer x' } });

    const blocker = await locker.connect();
    try {
      await blocker.query('begin');
      await blocker.query('lock table accounts in access exclusive mode');
      expect((await read()).status).toBe(500);
    } finally {
      await blocker.query('rollback');
      blocker.release();
    }
    expect((await read()).status).toBe(401);
  }, CLIENT_ABORT_MS);

  test('a request finding every client busy is refused instead of queueing forever', async () => {
    const pool = busyDb.$client;
    const held = await Promise.all(
      Array.from({ length: pool.options.max }, () => pool.connect()),
    );
    try {
      await expect(pool.query('select 1')).rejects.toThrow(/timeout/i);
    } finally {
      held.forEach((client) => client.release());
    }
    expect((await pool.query('select 1 as ok')).rows[0].ok).toBe(1);
  }, CLIENT_ABORT_MS);
});
