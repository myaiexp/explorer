// The service-wide storage ceiling: what a full database refuses and still allows
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import {
  app,
  authHeaders,
  createTestAccount,
  db,
  insertTestVisit,
  makeVisit,
  resetRateLimiter,
  seedAllSections,
  truncateAll,
  VISIT_BODY,
  type TestAccount,
} from './helpers.js';
import { createApp } from '../src/app.js';
import { schema } from '../src/db.js';
import { createServiceStorage } from '../src/lib/service-storage.js';

// No database is under one byte, so this app always sees the ceiling as passed.
const fullApp = createApp(db, { maxServiceBytes: 1 });

let account: TestAccount;

beforeEach(async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  await truncateAll();
  resetRateLimiter();
  account = await createTestAccount();
});

afterEach(() => vi.restoreAllMocks());

function send(method: string, path: string, body?: unknown) {
  return fullApp.request(`/api/${account.username}${path}`, {
    method,
    body: body === undefined ? undefined : JSON.stringify(body),
    headers: { 'content-type': 'application/json', ...authHeaders(account.token) },
  });
}

async function visitIds(): Promise<string[]> {
  const rows = await db
    .select({ id: schema.visits.id })
    .from(schema.visits)
    .where(eq(schema.visits.username, account.username));
  return rows.map((r) => r.id).sort();
}

describe('the measured size', () => {
  test('is the real size of the connected database', async () => {
    expect(await createServiceStorage(db, { maxBytes: 1 }).isFull()).toBe(true);
    expect(await createServiceStorage(db).isFull()).toBe(false);
  });
});

describe('past the service ceiling', () => {
  test('a new account is refused with 507 and no row is written', async () => {
    const res = await fullApp.request('/api/accounts', { method: 'POST' });
    expect(res.status).toBe(507);
    expect(await db.select().from(schema.accounts)).toHaveLength(1);
  });

  test.each([
    ['visits', VISIT_BODY],
    ['history', VISIT_BODY],
    ['favorites', { destName: 'park' }],
    ['saved-locations', { label: 'Home', value: '60,25' }],
  ])('a new %s row is refused with 507', async (section, body) => {
    expect((await send('PUT', `/${section}/new`, body)).status).toBe(507);
  });

  test('an update that grows its row is refused and the stored row is unchanged', async () => {
    await insertTestVisit(account.username, 'v');
    const res = await send('PUT', '/visits/v', { ...VISIT_BODY, destName: 'longer' });
    expect(res.status).toBe(507);
    const [row] = await db.select().from(schema.visits);
    expect(row.destName).toBeNull();
  });

  test('growth on disk is refused even when the text is no longer than before', async () => {
    const blob = 'a'.repeat(40_000);
    await db.insert(schema.favorites).values({ id: 'f', username: account.username, payload: { blob } });
    const random = Array.from({ length: 40_000 }, () => Math.floor(Math.random() * 36).toString(36)).join('');
    expect((await send('PUT', '/favorites/f', { blob: random })).status).toBe(507);
    const res = await send('POST', '/import', { favorites: [{ id: 'f', payload: { blob: random } }] });
    expect(res.status).toBe(507);
    const [row] = await db.select().from(schema.favorites);
    expect(row.payload).toEqual({ blob });
  });

  test('an update that does not grow its row still lands', async () => {
    await insertTestVisit(account.username, 'v');
    expect((await send('PUT', '/visits/v', { ...VISIT_BODY, distance: 9 })).status).toBe(204);
    const [row] = await db.select().from(schema.visits);
    expect(row.distance).toBe(9);
  });

  test('an import that grows the account is refused and keeps what was stored', async () => {
    await insertTestVisit(account.username, 'old');
    const res = await send('POST', '/import', { visits: [makeVisit('new-1'), makeVisit('new-2')] });
    expect(res.status).toBe(507);
    expect(await visitIds()).toEqual(['old']);
  });

  test('an import that shrinks the account still lands', async () => {
    await seedAllSections(account.username);
    expect((await send('POST', '/import', { visits: [makeVisit('only')] })).status).toBe(204);
    expect(await visitIds()).toEqual(['only']);
  });

  test('reads, row deletes and account deletion still work', async () => {
    await insertTestVisit(account.username, 'v');
    expect((await send('GET', '')).status).toBe(200);
    expect((await send('DELETE', '/visits/v')).status).toBe(204);
    expect(await visitIds()).toEqual([]);
    expect((await send('DELETE', '')).status).toBe(204);
  });
});

test('the default ceiling leaves an ordinary database writable', async () => {
  const res = await app.request(`/api/${account.username}/visits/v`, {
    method: 'PUT',
    body: JSON.stringify(VISIT_BODY),
    headers: { 'content-type': 'application/json', ...authHeaders(account.token) },
  });
  expect(res.status).toBe(204);
});
