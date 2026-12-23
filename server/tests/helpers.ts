// Shared integration-test fixtures — the guarded wander_test DB, the app, and account/row seeders.
import { Hono } from 'hono';
import { eq } from 'drizzle-orm';
import { createDb } from '../src/db.js';
import { createApp } from '../src/app.js';
import { schema } from '../src/db.js';
import { resetRateLimiter } from '../src/middleware/rate-limit.js';
import { PROXY_SOCKET_FLAG } from '../src/lib/client-ip.js';
import { resolveTestDatabaseUrl } from './test-db.js';

// Guarded test DB URL — resolveTestDatabaseUrl() throws unless the db name ends
// in _test, so truncateAll() below can never wipe production (see test-db.ts).
export const db = createDb(resolveTestDatabaseUrl());
export const app: Hono = createApp(db);
export { resetRateLimiter };

export async function truncateAll(): Promise<void> {
  // Delete in child-first order to avoid FK constraint violations
  await db.delete(schema.visits);
  await db.delete(schema.favorites);
  await db.delete(schema.savedLocations);
  await db.delete(schema.history);
  await db.delete(schema.accounts);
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
export function authHeaders(token: string): Record<string, string> {
  return { Authorization: `Bearer ${token}` };
}

// Hono `app.request` Env that simulates a request nginx delivered over
// /run/wander-api.sock — the only path on which lib/client-ip.ts trusts
// forwarding headers (audit #1342, finding #10094). Without it, client-supplied
// XFF / X-Real-IP is ignored and the rate-limit key is 'unknown'.
export const TRUSTED_PROXY_ENV = { [PROXY_SOCKET_FLAG]: true } as const;

export const VISIT_BODY = {
  date: '2026-04-27T10:00:00Z',
  startLat: 60.0,
  startLng: 25.0,
  destLat: 60.1,
  destLng: 25.1,
  distance: 5,
};

export async function insertTestVisit(username: string, id = 'test-visit-1'): Promise<void> {
  await db.insert(schema.visits).values({
    id,
    username,
    date: VISIT_BODY.date,
    startLat: VISIT_BODY.startLat,
    startLng: VISIT_BODY.startLng,
    destLat: VISIT_BODY.destLat,
    destLng: VISIT_BODY.destLng,
    distance: VISIT_BODY.distance,
  });
}

export async function insertTestFavorite(username: string, id = 'test-fav-1'): Promise<void> {
  await db.insert(schema.favorites).values({
    id,
    username,
    payload: { name: 'Test Place', lat: 60.0, lng: 25.0 },
  });
}

// Minimal valid visit/history row for an import body — required fields only.
export const makeVisit = (id: string) => ({ id, ...VISIT_BODY });

// One row in every section, so a test can prove exactly which ones survive.
export async function seedAllSections(username: string): Promise<void> {
  await insertTestVisit(username, 'seed-visit');
  await insertTestFavorite(username, 'seed-fav');
  await db.insert(schema.savedLocations).values({ id: 'seed-sl', username, label: 'Seed', value: '60,25' });
  await db.insert(schema.history).values({ username, ...makeVisit('seed-hist') });
}
