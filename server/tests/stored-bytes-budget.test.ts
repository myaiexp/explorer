// PUT / import per-account stored-jsonb budget (finding #7756)
import { describe, test, expect, beforeEach } from 'vitest';
import { Hono } from 'hono';
import { sql, eq, and } from 'drizzle-orm';
import {
  app,
  db,
  truncateAll,
  createTestAccount,
  resetRateLimiter,
  authHeaders,
  insertTestVisit,
  VISIT_BODY,
} from './helpers.js';
import { schema } from '../src/db.js';
import {
  estimateRowStoredBytes,
  estimateStoredSnapshotBytes,
  incomingJsonbBytes,
} from '../src/lib/snapshot-size.js';
import { resultRows } from '../src/lib/result-rows.js';
import { MAX_IMPORT_BODY_BYTES, MAX_STORED_BYTES } from '../src/lib/limits.js';
import { importRoutes } from '../src/routes/import.js';

function bytesOf(result: unknown): number {
  return Number(resultRows<{ bytes: unknown }>(result)[0]?.bytes);
}

beforeEach(async () => {
  await truncateAll();
  resetRateLimiter();
});

async function fillStoredBytes(username: string, id = 'fat-fill'): Promise<void> {
  // Bypass PUT row/payload caps so the account sits on the stored-bytes budget.
  // jsonb_build_object('blob', repeat('x', N)) is N plus a few wrapper bytes.
  await db.execute(sql`
    INSERT INTO favorites (id, username, payload)
    VALUES (${id}, ${username}, jsonb_build_object('blob', repeat('x', ${MAX_STORED_BYTES})))
  `);
}

describe('stored jsonb byte estimate matches postgres (finding #11797)', () => {
  test('a PUT polyline\'s incomingJsonbBytes equals octet_length(::text)', async () => {
    const { username: u, token } = await createTestAccount();
    const routeCoords = [[24.94, 61.5], [24.95, 61.6], [24.96, 61.7]];
    const returnRouteCoords = [[24.96, 61.7], [24.95, 61.6]];
    const res = await app.request(`/api/${u}/visits/v-coords`, {
      method: 'PUT',
      body: JSON.stringify({ ...VISIT_BODY, routeCoords, returnRouteCoords }),
      headers: { 'content-type': 'application/json', ...authHeaders(token) },
    });
    expect(res.status).toBe(204);

    const result = await db.execute(sql`
      SELECT octet_length(route_coords::text)
        + octet_length(return_route_coords::text) AS bytes
      FROM visits WHERE username = ${u} AND id = 'v-coords'
    `);
    expect(incomingJsonbBytes(schema.visits, { routeCoords, returnRouteCoords })).toBe(bytesOf(result));
  });

  test('each section row is measured from its own table, and the snapshot is their sum', async () => {
    const { username: u } = await createTestAccount();
    const other = await createTestAccount();
    const trip = {
      id: 'same-id',
      username: u,
      date: '2026-01-01T00:00:00Z',
      startLat: 60, startLng: 25, destLat: 61, destLng: 26,
      distance: 1,
    };
    // One id in all four sections, each a different size, so reading the wrong
    // table returns the wrong number.
    const rows = [
      { table: schema.visits, row: { ...trip, routeCoords: [[60, 25]], returnRouteCoords: [[61, 26]] } },
      { table: schema.history, row: { ...trip, routeCoords: [[60, 25], [61, 26], [62, 27]] } },
      { table: schema.favorites, row: { id: 'same-id', username: u, payload: { b: 'ä'.repeat(50), aa: 1 } } },
      { table: schema.savedLocations, row: { id: 'same-id', username: u, label: 'Home', value: '60,25' } },
    ];
    await db.insert(schema.favorites).values({ id: 'x', username: other.username, payload: { n: 'theirs' } });

    const sizes: number[] = [];
    for (const { table, row } of rows) {
      await db.insert(table).values(row as never);
      const stored = await estimateRowStoredBytes(db, table, u, 'same-id');
      expect(stored).toBe(incomingJsonbBytes(table, row));
      sizes.push(stored);
    }
    expect(new Set(sizes).size).toBe(4);
    expect(sizes[3]).toBe(0);
    expect(await estimateStoredSnapshotBytes(db, u)).toBe(sizes.reduce((a, b) => a + b, 0));
    expect(await estimateRowStoredBytes(db, schema.visits, u, 'missing')).toBe(0);
  });
});

describe('PUT per-account stored-bytes budget (finding #7756)', () => {
  test('rejects a new favorite once stored jsonb is at MAX_STORED_BYTES', async () => {
    const { username: u, token } = await createTestAccount();
    await fillStoredBytes(u);

    const res = await app.request(`/api/${u}/favorites/f-new`, {
      method: 'PUT',
      body: JSON.stringify({ destName: 'park', destLat: 60.2, destLng: 25.2 }),
      headers: { 'content-type': 'application/json', ...authHeaders(token) },
    });
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: string };
    expect(body.error).toMatch(/stored size/i);
    expect(body.error).toMatch(String(MAX_STORED_BYTES));

    const rows = await db
      .select({ id: schema.favorites.id })
      .from(schema.favorites)
      .where(eq(schema.favorites.username, u));
    expect(rows.map((r) => r.id)).toEqual(['fat-fill']);
  });

  test('still replaces an over-budget row with a smaller payload', async () => {
    const { username: u, token } = await createTestAccount();
    await fillStoredBytes(u);

    const res = await app.request(`/api/${u}/favorites/fat-fill`, {
      method: 'PUT',
      body: JSON.stringify({ destName: 'tiny' }),
      headers: { 'content-type': 'application/json', ...authHeaders(token) },
    });
    expect(res.status).toBe(204);

    const [row] = await db
      .select()
      .from(schema.favorites)
      .where(and(eq(schema.favorites.username, u), eq(schema.favorites.id, 'fat-fill')));
    expect(row.payload).toEqual({ destName: 'tiny' });
  });

  test("one account at the budget does not block another account's insert", async () => {
    const a = await createTestAccount();
    const b = await createTestAccount();
    await fillStoredBytes(a.username);

    const res = await app.request(`/api/${b.username}/favorites/b-1`, {
      method: 'PUT',
      body: JSON.stringify({ destName: 'other' }),
      headers: { 'content-type': 'application/json', ...authHeaders(b.token) },
    });
    expect(res.status).toBe(204);
  });

  test('still inserts a saved-location at the budget (no jsonb contribution)', async () => {
    const { username: u, token } = await createTestAccount();
    await fillStoredBytes(u);

    const res = await app.request(`/api/${u}/saved-locations/home`, {
      method: 'PUT',
      body: JSON.stringify({ label: 'Home', value: '60.1,24.9' }),
      headers: { 'content-type': 'application/json', ...authHeaders(token) },
    });
    expect(res.status).toBe(204);
  });
});

describe('POST /api/:username/import stored-bytes budget (finding #7756)', () => {
  test('the import body cap cannot outgrow the stored budget (finding #12626)', () => {
    // A live POST is rejected by bodyLimit before the handler's quota runs,
    // so raising MAX_IMPORT_BODY_BYTES past MAX_STORED_BYTES is the change
    // that would make that quota load-bearing. This fails when the two drift.
    expect(MAX_IMPORT_BODY_BYTES).toBeLessThanOrEqual(MAX_STORED_BYTES);
  });

  test('rejects an import whose incoming jsonb exceeds the stored budget and keeps the seeded row (finding #12626)', async () => {
    const { username: u, token } = await createTestAccount();
    await insertTestVisit(u, 'survivor');

    // The production cap is unreachable: bodyLimit stops a request at 5 MiB
    // and the quota is 32 MiB. The seam lowers only this app's cap. A favorite
    // payload is well over 1 byte, so the handler's incoming-only check has to
    // be what returns the 400 — deleting it turns this into a 204 wipe.
    const capped = new Hono();
    capped.route('/api', importRoutes(db, { maxStoredBytes: 1 }));
    const res = await capped.request(`/api/${u}/import`, {
      method: 'POST',
      body: JSON.stringify({
        favorites: [{ id: 'f-1', destName: 'park' }],
      }),
      headers: { 'content-type': 'application/json', ...authHeaders(token) },
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: 'import exceeds maximum stored size of 1 bytes',
    });

    const visits = await db
      .select({ id: schema.visits.id })
      .from(schema.visits)
      .where(eq(schema.visits.username, u));
    expect(visits.map((r) => r.id)).toEqual(['survivor']);
    const favorites = await db
      .select({ id: schema.favorites.id })
      .from(schema.favorites)
      .where(eq(schema.favorites.username, u));
    expect(favorites).toHaveLength(0);
  });

  test('a small import still replaces an over-budget account (replace, not add)', async () => {
    const { username: u, token } = await createTestAccount();
    await fillStoredBytes(u);

    const res = await app.request(`/api/${u}/import`, {
      method: 'POST',
      body: JSON.stringify({
        visits: [],
        favorites: [{ id: 'f-1', destName: 'park' }],
        savedLocations: [],
        history: [],
      }),
      headers: { 'content-type': 'application/json', ...authHeaders(token) },
    });
    expect(res.status).toBe(204);

    const rows = await db
      .select({ id: schema.favorites.id })
      .from(schema.favorites)
      .where(eq(schema.favorites.username, u));
    expect(rows.map((r) => r.id)).toEqual(['f-1']);
  });
});
