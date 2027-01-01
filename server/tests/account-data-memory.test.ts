// GET /:username — what bounds the memory of one snapshot, and of several at once
import { describe, test, expect } from 'vitest';
import { sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { createTestAccount, db, installServerLifecycle, insertTrip, sendAs } from './helpers.js';
import { schema } from '../src/db.js';
import { GET_SNAPSHOT_MAX_BYTES } from '../src/lib/limits.js';
import { accountDataRoutes } from '../src/routes/account-data.js';

installServerLifecycle();

interface TripRow { id: string; routeCoords: unknown }
interface Snapshot {
  visits: TripRow[];
  history: TripRow[];
  favorites: Array<{ id: string; payload: Record<string, unknown> }>;
}

// `count` favorites of `bytes` blob characters each; fat-1 is the newest.
async function seedFatFavorites(username: string, count: number, bytes: number): Promise<void> {
  await db.execute(sql`
    INSERT INTO favorites (id, username, payload, updated_at)
    SELECT 'fat-' || g, ${username},
           jsonb_build_object('destLat', 60, 'destName', 'Park', 'blob', repeat('x', ${bytes}::int)),
           timestamptz '2026-06-01' - g * interval '1 day'
    FROM generate_series(1, ${count}::int) AS g
  `);
}

// `count` trips of 50,000 coordinate pairs (about 850 KB of jsonb text); fat-1 is the newest.
async function seedFatTrips(table: 'visits' | 'history', username: string, count: number): Promise<void> {
  await db.execute(sql`
    INSERT INTO ${sql.identifier(table)}
      (id, username, date, start_lat, start_lng, dest_lat, dest_lng, distance, route_coords)
    SELECT 'fat-' || g, ${username}, timestamptz '2026-06-01' - g * interval '1 day', 60, 25, 60, 25, 5,
           ('[' || rtrim(repeat('[60.12, 25.12], ', 50000), ', ') || ']')::jsonb
    FROM generate_series(1, ${count}::int) AS g
  `);
}

const withRoute = (rows: TripRow[]) => rows.filter((r) => r.routeCoords !== null).map((r) => r.id);

describe('GET /api/:username byte budget', () => {
  test('50 favorites near the payload cap answer within the budget, newest whole and the rest light', async () => {
    const account = await createTestAccount();
    await seedFatFavorites(account.username, 50, 500_000);

    const res = await sendAs(account, 'GET', '');
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(GET_SNAPSHOT_MAX_BYTES);

    const { favorites } = JSON.parse(text) as Snapshot;
    expect(favorites).toHaveLength(50);
    const byId = Object.fromEntries(favorites.map((f) => [f.id, f.payload]));
    expect(byId['fat-1']).toHaveProperty('blob');
    expect(byId['fat-50']).toEqual({ destLat: 60, destName: 'Park' });
  });

  test('the sections share one budget, and each keeps its newest routes', async () => {
    const account = await createTestAccount();
    await seedFatTrips('visits', account.username, 8);
    await seedFatTrips('history', account.username, 8);
    await seedFatFavorites(account.username, 8, 500_000);

    const res = await sendAs(account, 'GET', '');
    const text = await res.text();
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(GET_SNAPSHOT_MAX_BYTES + 20_000);

    const body = JSON.parse(text) as Snapshot;
    expect([body.visits.length, body.history.length, body.favorites.length]).toEqual([8, 8, 8]);
    expect(withRoute(body.visits)).toContain('fat-1');
    expect(withRoute(body.history)).toContain('fat-1');
    expect(body.favorites.find((f) => f.id === 'fat-1')?.payload).toHaveProperty('blob');
  });

  test('a newest row over the whole budget does not cost the older rows their routes', async () => {
    const account = await createTestAccount();
    await insertTrip(schema.visits, account.username, 'small', {
      date: '2026-01-01T00:00:00Z', routeCoords: [[60, 25], [60.1, 25.1]],
    });
    await db.execute(sql`
      INSERT INTO visits (id, username, date, start_lat, start_lng, dest_lat, dest_lng, distance, route_coords)
      VALUES ('huge', ${account.username}, '2026-02-01', 60, 25, 60, 25, 5,
              to_jsonb(repeat('x', ${GET_SNAPSHOT_MAX_BYTES}::int)))
    `);

    const body = await (await sendAs(account, 'GET', '')).json() as Snapshot;
    expect(body.visits).toHaveLength(2);
    expect(withRoute(body.visits)).toEqual(['small']);
  });

  test('a light favorite carries only short scalars, whatever its bookmark keys hold', async () => {
    const account = await createTestAccount();
    await seedFatFavorites(account.username, 50, 10);
    await db.insert(schema.favorites).values({
      id: 'old',
      username: account.username,
      updatedAt: new Date('2020-01-01'),
      payload: {
        destLat: 60.2, tripMode: 'round', routeDuration: null,
        destName: 'x'.repeat(100_000), startLabel: [[1], [2]], distance: { a: 1 },
      },
    });

    const body = await (await sendAs(account, 'GET', '')).json() as Snapshot;
    expect(body.favorites.find((f) => f.id === 'old')?.payload).toEqual({ destLat: 60.2, tripMode: 'round' });
  });
});

// Parsed jsonb takes many times its text size: 8 MiB of `{}` was enough for two
// parallel requests to kill the service. A number JSON.parse would round shows that
// the stored text was copied into the response instead.
describe('GET /api/:username copies stored jsonb without parsing it', () => {
  const EXACT = '12345678901234567890';

  test.each(['', '?geometry=full'] as const)('GET %s', async (query) => {
    const account = await createTestAccount();
    await db.execute(sql`
      INSERT INTO favorites (id, username, payload)
      VALUES ('f', ${account.username}, ${`{"n": ${EXACT}}`}::jsonb)
    `);
    for (const table of ['visits', 'history']) {
      await db.execute(sql`
        INSERT INTO ${sql.identifier(table)}
          (id, username, date, start_lat, start_lng, dest_lat, dest_lng, distance, route_coords, return_route_coords)
        VALUES ('t', ${account.username}, '2026-02-01', 60, 25, 60, 25, 5,
                ${`[${EXACT}]`}::jsonb, ${`[${EXACT}]`}::jsonb)
      `);
    }

    const res = await sendAs(account, 'GET', query);
    expect(res.headers.get('content-type')).toBe('application/json');
    expect((await res.text()).split(EXACT)).toHaveLength(1 + 5);
  });
});

describe('GET /api/:username concurrency', () => {
  test('past the running and waiting limits a request gets 503 with Retry-After, and the running one finishes', async () => {
    const account = await createTestAccount();
    const small = new Hono().route('/api', accountDataRoutes(db, { maxConcurrent: 1, maxWaiting: 0 }));
    const get = () => sendAs(account, 'GET', '', undefined, { app: small });

    // The lock holds whichever request runs first inside its read until the other is refused.
    const { refused, both } = await db.transaction(async (tx) => {
      await tx.execute(sql`LOCK TABLE visits IN ACCESS EXCLUSIVE MODE`);
      const sent = [get(), get()];
      return { refused: await Promise.race(sent), both: sent };
    });
    expect(refused.status).toBe(503);
    expect(refused.headers.get('Retry-After')).toBe('5');
    expect((await Promise.all(both)).map((r) => r.status).sort()).toEqual([200, 503]);

    expect((await get()).status).toBe(200);
  });
});
