// lastAppliedWhen against real Postgres — the guard's "what is already applied" input.
//
// Each case that alters drizzle's table does it inside a transaction that is rolled
// back, so wander_test keeps its journal and the error codes are Postgres's own.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { lastAppliedWhen } from '../src/lib/last-applied-migration.js';
import { resolveTestDatabaseUrl } from './test-db.js';

const journal = JSON.parse(
  readFileSync(new URL('../drizzle/meta/_journal.json', import.meta.url), 'utf8'),
) as { entries: { when: number }[] };

const client = new pg.Client({ connectionString: resolveTestDatabaseUrl() });
beforeAll(() => client.connect());
afterAll(() => client.end());
beforeEach(() => client.query('begin'));
afterEach(() => client.query('rollback'));

describe('lastAppliedWhen', () => {
  test('is the newest journal entry on a fully migrated database, as a number', async () => {
    expect(await lastAppliedWhen(client)).toBe(Math.max(...journal.entries.map((e) => e.when)));
  });

  test('takes the greatest created_at, not the last row inserted', async () => {
    await client.query('delete from drizzle.__drizzle_migrations');
    await client.query(
      "insert into drizzle.__drizzle_migrations (hash, created_at) values ('a', 100), ('b', 300), ('c', 200)",
    );
    expect(await lastAppliedWhen(client)).toBe(300);
  });

  test('is null when the table exists but is empty', async () => {
    await client.query('delete from drizzle.__drizzle_migrations');
    expect(await lastAppliedWhen(client)).toBeNull();
  });

  test('is null when the migrations table is missing', async () => {
    await client.query('drop table drizzle.__drizzle_migrations');
    expect(await lastAppliedWhen(client)).toBeNull();
  });

  test('is null when the whole drizzle schema is missing', async () => {
    await client.query('drop schema drizzle cascade');
    expect(await lastAppliedWhen(client)).toBeNull();
  });

  test('throws any other error instead of reporting a fresh database', async () => {
    await client.query('alter table drizzle.__drizzle_migrations rename column created_at to renamed');
    await expect(lastAppliedWhen(client)).rejects.toMatchObject({ code: '42703' });
  });
});
