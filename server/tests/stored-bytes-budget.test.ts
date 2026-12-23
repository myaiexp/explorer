// PUT / import per-account stored-bytes budget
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
  incomingStoredBytes,
  storedJsonbBytes,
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

describe('stored byte estimate matches postgres', () => {
  test('a PUT polyline\'s storedJsonbBytes equals octet_length(::text)', async () => {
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
    expect(storedJsonbBytes(routeCoords) + storedJsonbBytes(returnRouteCoords)).toBe(bytesOf(result));
  });

  test('numbers are counted as postgres prints them, without exponents', async () => {
    const numbers = [0, -0, 24.94, 1e20, 1e21, -1e21, 1.5e300, Number.MAX_VALUE,
      1e-6, 1e-7, -1.25e-7, Number.MIN_VALUE, 123456789012345680000000];
    for (let i = 0; i < 200; i++) {
      numbers.push((Math.random() - 0.5) * 10 ** Math.floor(Math.random() * 600 - 300));
    }
    const result = await db.execute(sql`
      SELECT octet_length(e.value::text) AS bytes
      FROM jsonb_array_elements(${JSON.stringify(numbers)}::jsonb) WITH ORDINALITY AS e(value, n)
      ORDER BY e.n
    `);
    const stored = resultRows<{ bytes: number }>(result).map((r) => r.bytes);
    expect(numbers.map((n) => [n, storedJsonbBytes(n)])).toEqual(numbers.map((n, i) => [n, stored[i]]));
  });

  test('random documents are counted as postgres prints them', async () => {
    const pick = <T>(items: T[]): T => items[Math.floor(Math.random() * items.length)];
    const scalars = [null, true, false, 0, -1.5, 3e-9, 7e22, '', 'park', 'Töölö 公園 😀', 'q"\\\n\t\u0001'];
    const doc = (depth: number): unknown => {
      const size = Math.floor(Math.random() * 4);
      if (depth === 0 || Math.random() < 0.3) return pick(scalars);
      if (Math.random() < 0.5) return Array.from({ length: size }, () => doc(depth - 1));
      return Object.fromEntries(
        Array.from({ length: size }, () => [pick(['a', 'bb', 'ä', 'k"y', '']), doc(depth - 1)]),
      );
    };
    // Wrapped, because a bare null at the top is SQL NULL and counts as 0.
    const docs = Array.from({ length: 300 }, () => [doc(5)]);
    const result = await db.execute(sql`
      SELECT octet_length(e.value::text) AS bytes
      FROM jsonb_array_elements(${JSON.stringify(docs)}::jsonb) WITH ORDINALITY AS e(value, n)
      ORDER BY e.n
    `);
    const stored = resultRows<{ bytes: number }>(result).map((r) => r.bytes);
    expect(docs.map((d) => [d, storedJsonbBytes(d)])).toEqual(docs.map((d, i) => [d, stored[i]]));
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
      startLabel: 'Töölö', destName: '公園', tripMode: 'round',
    };
    // One id in all four sections, each a different size, so reading the wrong
    // table returns the wrong number.
    const rows = [
      { table: schema.visits, row: { ...trip, routeCoords: [[60, 25]], returnRouteCoords: [[61, 26]], poiCategory: 'nature' } },
      { table: schema.history, row: { ...trip, routeCoords: [[60, 25], [61, 26], [62, 27]] } },
      { table: schema.favorites, row: { id: 'same-id', username: u, payload: { b: 'ä'.repeat(50), aa: 1 } } },
      { table: schema.savedLocations, row: { id: 'same-id', username: u, label: 'Home', value: '60,25' } },
    ];
    await db.insert(schema.favorites).values({ id: 'x', username: other.username, payload: { n: 'theirs' } });

    const sizes: number[] = [];
    for (const { table, row } of rows) {
      await db.insert(table).values(row as never);
      const stored = await estimateRowStoredBytes(db, table, u, 'same-id');
      expect(stored).toBe(incomingStoredBytes(table, row));
      sizes.push(stored);
    }
    expect(new Set(sizes).size).toBe(4);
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

  test('rejects a new saved location at the budget — its text counts too', async () => {
    const { username: u, token } = await createTestAccount();
    await fillStoredBytes(u);

    const res = await app.request(`/api/${u}/saved-locations/home`, {
      method: 'PUT',
      body: JSON.stringify({ label: 'Home', value: '60.1,24.9' }),
      headers: { 'content-type': 'application/json', ...authHeaders(token) },
    });
    expect(res.status).toBe(409);
  });

  test('visit text alone can fill the budget', async () => {
    const { username: u, token } = await createTestAccount();
    // 9,000 rows of maximum-length CJK text: about 87 MB with no jsonb at all.
    await db.execute(sql`
      INSERT INTO visits (id, username, date, start_lat, start_lng, dest_lat, dest_lng, distance,
                          dest_name, start_label, trip_mode, poi_category)
      SELECT 'v' || g::text, ${u}, now(), 60, 25, 60, 25, 1,
             repeat('公', 2000), repeat('公', 500), repeat('公', 500), repeat('公', 500)
      FROM generate_series(1, 9000) AS g
    `);

    const res = await app.request(`/api/${u}/visits/one-more`, {
      method: 'PUT',
      body: JSON.stringify(VISIT_BODY),
      headers: { 'content-type': 'application/json', ...authHeaders(token) },
    });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toMatch(/stored size/i);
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
