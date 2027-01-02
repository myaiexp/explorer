// Shared integration-test fixtures — the guarded wander_test DB, the app, and account/row seeders and readers.
import { eq, getTableColumns, sql, type SQL } from 'drizzle-orm';
import type { PgColumn, PgInsertValue } from 'drizzle-orm/pg-core';
import { beforeEach } from 'vitest';
import { Hono } from 'hono';
import { createDb } from '../src/db.js';
import { createApp } from '../src/app.js';
import { schema } from '../src/db.js';
import { resetRateLimiter } from '../src/middleware/rate-limit.js';
import { resolveTestDatabaseUrl } from './test-db.js';

// Guarded test DB URL — resolveTestDatabaseUrl() throws unless the db name ends
// in _test, so truncateAll() below can never wipe production (see test-db.ts).
export const db = createDb(resolveTestDatabaseUrl());
export const app: Hono = createApp(db);
export { TRUSTED_PROXY_ENV } from './rate-limit-harness.js';

async function truncateAll(): Promise<void> {
  // Delete in child-first order to avoid FK constraint violations
  await db.delete(schema.visits);
  await db.delete(schema.favorites);
  await db.delete(schema.savedLocations);
  await db.delete(schema.history);
  await db.delete(schema.accounts);
}

// Everything one test can leave behind for the next: stored rows, and the rate-limit
// tokens its requests spent. State a later feature keeps between requests is reset here.
export async function resetServerState(): Promise<void> {
  await truncateAll();
  resetRateLimiter();
}

// Call once at the top of a suite. A suite whose own setup has to run before or after
// the reset calls resetServerState() inside its beforeEach instead.
export function installServerLifecycle(): void {
  beforeEach(resetServerState);
}

export interface TestAccount {
  username: string;
  token: string;
}

export async function createTestAccount(): Promise<TestAccount> {
  const res = await app.request('/api/accounts', { method: 'POST' });
  if (res.status !== 201) throw new Error(`createTestAccount failed: ${res.status}`);
  const { username, token } = await res.json() as TestAccount;
  return { username, token };
}

// Bearer auth header for a token-protected request.
function authHeaders(token: string): Record<string, string> {
  return { Authorization: `Bearer ${token}` };
}

// An account no test creates: every authenticated route answers it with a 401.
export const MISSING_ACCOUNT: TestAccount = { username: 'no-such-user-99', token: 'any-token' };

// What follows /api/<username>. The type makes a path without its leading slash a
// compile error; at runtime it would only show up as a request to another username.
export type AccountPath = '' | `/${string}` | `?${string}`;

export interface SendOptions {
  /** The app to send to, for a suite that builds one with its own limits. */
  app?: Hono;
  /** Hono Env — TRUSTED_PROXY_ENV for a request that arrives through nginx. */
  env?: object;
  /** Sent in addition to the content type and the Bearer token. */
  headers?: Record<string, string>;
  /** Body text sent as it is, for invalid JSON or padding. Replaces `body`. */
  rawBody?: string;
}

// One request to an account's own routes, with its Bearer token and a JSON body.
// An account without a token sends no Authorization header.
export async function sendAs(
  account: { username: string; token?: string },
  method: string,
  path: AccountPath,
  body?: unknown,
  opts: SendOptions = {},
): Promise<Response> {
  const text = opts.rawBody ?? (body === undefined ? undefined : JSON.stringify(body));
  return (opts.app ?? app).request(
    `/api/${account.username}${path}`,
    {
      method,
      body: text,
      headers: {
        ...(text === undefined ? {} : { 'content-type': 'application/json' }),
        ...(account.token === undefined ? {} : authHeaders(account.token)),
        ...opts.headers,
      },
    },
    opts.env,
  );
}

export const VISIT_BODY = {
  date: '2026-04-27T10:00:00Z',
  startLat: 60.0,
  startLng: 25.0,
  destLat: 60.1,
  destLng: 25.1,
  distance: 5,
};

// Minimal valid visit/history row for a request body — required fields only.
export const makeVisit = (id: string) => ({ id, ...VISIT_BODY });

// UTC day i of 2026, counted from 0 for January 1st and running on past the month's end.
export function dayStamp(i: number): string {
  return new Date(Date.UTC(2026, 0, i + 1)).toISOString();
}

type TripTable = typeof schema.visits | typeof schema.history;

// The columns visits and history share.
type TripOverrides = Partial<Omit<typeof schema.history.$inferInsert, 'id' | 'username'>>;

export async function insertTrip(
  table: TripTable,
  username: string,
  id: string,
  overrides: TripOverrides = {},
): Promise<void> {
  await db.insert(table).values({ ...makeVisit(id), username, ...overrides });
}

// Trips built inside Postgres, for rows too many or too large to send from here, or
// holding a value JavaScript would round. The required columns come from VISIT_BODY.
// `columns` adds to or replaces them: a plain value, or SQL that may use the row number
// `g`, which runs from 1 to `count`. Each is cast to its column's type.
export async function insertTripsSql<T extends TripTable>(
  table: T,
  username: string,
  count: number,
  columns: { id: SQL | string } & { [K in keyof T['$inferInsert']]?: SQL | string | number },
): Promise<void> {
  const tableColumns = getTableColumns(table) as Record<string, PgColumn>;
  const cells = Object.entries({ ...VISIT_BODY, ...columns, username }).map(([key, value]) => {
    const column = tableColumns[key];
    return {
      name: sql.identifier(column.name),
      value: sql`CAST(${value} AS ${sql.raw(column.getSQLType())})`,
    };
  });
  await db.execute(sql`
    INSERT INTO ${table} (${sql.join(cells.map((c) => c.name), sql`, `)})
    SELECT ${sql.join(cells.map((c) => c.value), sql`, `)}
    FROM generate_series(1, ${count}::int) AS g
  `);
}

export async function insertTestVisit(username: string, id = 'test-visit-1'): Promise<void> {
  await insertTrip(schema.visits, username, id);
}

// Overrides are plain values, or SQL for one JavaScript would round.
type FavoriteOverrides = Partial<Omit<PgInsertValue<typeof schema.favorites>, 'id' | 'username'>>;

export async function insertFavorite(
  username: string,
  id: string,
  overrides: FavoriteOverrides = {},
): Promise<void> {
  await db.insert(schema.favorites).values({
    id,
    username,
    payload: { name: 'Test Place', lat: 60.0, lng: 25.0 },
    ...overrides,
  });
}

// `count` favorites of `bytes` blob characters each, built inside Postgres, so neither
// the PUT caps nor a request body limits their size; fat-1 is the newest.
export async function seedFatFavorites(username: string, count: number, bytes: number): Promise<void> {
  await db.execute(sql`
    INSERT INTO favorites (id, username, payload, updated_at)
    SELECT 'fat-' || g, ${username},
           jsonb_build_object('destLat', 60, 'destName', 'Park', 'blob', repeat('x', ${bytes}::int)),
           timestamptz '2026-06-01' - g * interval '1 day'
    FROM generate_series(1, ${count}::int) AS g
  `);
}

// One row in every section, so a test can prove exactly which ones survive.
export async function seedAllSections(username: string): Promise<void> {
  await insertTestVisit(username, 'seed-visit');
  await insertFavorite(username, 'seed-fav');
  await db.insert(schema.savedLocations).values({ id: 'seed-sl', username, label: 'Seed', value: '60,25' });
  await insertTrip(schema.history, username, 'seed-hist');
}

type SectionTable =
  | typeof schema.visits
  | typeof schema.favorites
  | typeof schema.savedLocations
  | typeof schema.history;

// An account's whole rows in one table, in no particular order, for a test that reads columns.
export async function rowsOf<T extends SectionTable | typeof schema.accounts>(
  table: T,
  username: string,
): Promise<T['$inferSelect'][]> {
  return db.select().from<SectionTable | typeof schema.accounts>(table).where(eq(table.username, username));
}

// The sorted row ids an account has in every section, for a test that asks which rows survived.
export async function storedIds(username: string) {
  const idsIn = async (table: SectionTable) =>
    (await db.select({ id: table.id }).from(table).where(eq(table.username, username))).map((r) => r.id).sort();
  return {
    visits: await idsIn(schema.visits),
    favorites: await idsIn(schema.favorites),
    savedLocations: await idsIn(schema.savedLocations),
    history: await idsIn(schema.history),
  };
}
