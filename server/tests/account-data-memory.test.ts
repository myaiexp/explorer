// GET /:username — what bounds the memory of one snapshot, and of several at once
import { describe, test, expect, onTestFinished, vi } from 'vitest';
import { sql } from 'drizzle-orm';
import { Hono } from 'hono';
import {
  createTestAccount,
  db,
  insertFavorite,
  insertTrip,
  insertTripsSql,
  installServerLifecycle,
  rowsOf,
  seedFatFavorites,
  sendAs,
} from './helpers.js';
import { schema } from '../src/db.js';
import { GET_SNAPSHOT_MAX_BYTES } from '../src/lib/limits.js';
import { accountSnapshotJson } from '../src/lib/account-snapshot.js';
import { accountDataRoutes } from '../src/routes/account-data.js';

installServerLifecycle();

interface TripRow { id: string; routeCoords: unknown }
interface Snapshot {
  visits: TripRow[];
  history: TripRow[];
  favorites: Array<{ id: string; payload: Record<string, unknown> }>;
}

// `count` trips of 50,000 coordinate pairs (about 850 KB of jsonb text); fat-1 is the newest.
async function seedFatTrips(
  table: typeof schema.visits | typeof schema.history,
  username: string,
  count: number,
): Promise<void> {
  await insertTripsSql(table, username, count, {
    id: sql`'fat-' || g`,
    date: sql`timestamptz '2026-06-01' - g * interval '1 day'`,
    routeCoords: sql`'[' || rtrim(repeat('[60.12, 25.12], ', 50000), ', ') || ']'`,
  });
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
    await seedFatTrips(schema.visits, account.username, 8);
    await seedFatTrips(schema.history, account.username, 8);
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
    await insertTripsSql(schema.visits, account.username, 1, {
      id: 'huge',
      date: '2026-02-01T00:00:00Z',
      routeCoords: sql`to_jsonb(repeat('x', ${GET_SNAPSHOT_MAX_BYTES}::int))`,
    });

    const body = await (await sendAs(account, 'GET', '')).json() as Snapshot;
    expect(body.visits).toHaveLength(2);
    expect(withRoute(body.visits)).toEqual(['small']);
  });

  test('a light favorite carries only short scalars, whatever its bookmark keys hold', async () => {
    const account = await createTestAccount();
    await seedFatFavorites(account.username, 50, 10);
    await insertFavorite(account.username, 'old', {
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

describe('one snapshot for measuring and reading', () => {
  test('a route replaced after the sizes were measured is not read', async () => {
    const account = await createTestAccount();
    const measured = [[60, 25], [60.1, 25.1]];
    await insertTrip(schema.visits, account.username, 'v', { routeCoords: measured });

    // Commits a new route on another connection right after the size query.
    const racing = Object.create(db, {
      transaction: {
        value: ((run, config) => db.transaction((tx) => {
          const execute = tx.execute.bind(tx);
          tx.execute = (async (query: Parameters<typeof execute>[0]) => {
            const sizes = await execute(query);
            await db.update(schema.visits).set({ routeCoords: [[61, 26], [61.1, 26.1], [61.2, 26.2]] });
            return sizes;
          }) as typeof tx.execute;
          return run(tx);
        }, config)) as typeof db.transaction,
      },
    }) as typeof db;

    const body = JSON.parse((await accountSnapshotJson(racing, account.username, false))!) as Snapshot;
    expect(body.visits[0]!.routeCoords).toEqual(measured);
    expect((await rowsOf(schema.visits, account.username))[0]!.routeCoords).toHaveLength(3);
  });
});

// Parsed jsonb takes many times its text size: 8 MiB of `{}` was enough for two
// parallel requests to kill the service. A number JSON.parse would round shows that
// the stored text was copied into the response instead.
describe('GET /api/:username copies stored jsonb without parsing it', () => {
  const EXACT = '12345678901234567890';

  test.each(['', '?geometry=full'] as const)('GET %s', async (query) => {
    const account = await createTestAccount();
    await insertFavorite(account.username, 'f', { payload: sql`${`{"n": ${EXACT}}`}::jsonb` });
    for (const table of [schema.visits, schema.history]) {
      await insertTripsSql(table, account.username, 1, {
        id: 't', routeCoords: `[${EXACT}]`, returnRouteCoords: `[${EXACT}]`,
      });
    }

    const res = await sendAs(account, 'GET', query);
    expect(res.headers.get('content-type')).toBe('application/json');
    expect((await res.text()).split(EXACT)).toHaveLength(1 + 5);
  });
});

// How many reads are stopped at a table lock another transaction holds on visits.
async function blockedReads(): Promise<number> {
  const { rows } = await db.execute<{ n: number }>(sql`
    SELECT count(*)::int AS n FROM pg_locks WHERE relation = 'visits'::regclass AND NOT granted`);
  return rows[0]!.n;
}

describe('GET /api/:username concurrency', () => {
  // The literal numbers, not the constants: they are what keeps the process under
  // its memory limit, and what lets an ordinary burst of page loads wait its turn.
  test('in production two snapshots are built at once, twenty wait, and the next is refused', async () => {
    const account = await createTestAccount();
    const sent = await db.transaction(async (tx) => {
      await tx.execute(sql`LOCK TABLE visits IN ACCESS EXCLUSIVE MODE`);
      const requests = Array.from({ length: 2 + 20 + 1 }, () => sendAs(account, 'GET', ''));
      expect((await Promise.race(requests)).status).toBe(503);
      await vi.waitFor(async () => expect(await blockedReads()).toBe(2));
      return requests;
    });
    const statuses = (await Promise.all(sent)).map((r) => r.status);
    expect(statuses.filter((s) => s === 200)).toHaveLength(22);
    expect(statuses.filter((s) => s === 503)).toHaveLength(1);
  });

  test('a wrong token is refused as such while every place is taken', async () => {
    const account = await createTestAccount();
    const small = new Hono().route('/api', accountDataRoutes(db, { maxConcurrent: 1, maxWaiting: 0 }));
    const running = await db.transaction(async (tx) => {
      await tx.execute(sql`LOCK TABLE visits IN ACCESS EXCLUSIVE MODE`);
      const first = sendAs(account, 'GET', '', undefined, { app: small });
      await vi.waitFor(async () => expect(await blockedReads()).toBe(1));
      const stranger = { username: account.username, token: 'wrong' };
      expect((await sendAs(stranger, 'GET', '', undefined, { app: small })).status).toBe(401);
      return [first];
    });
    expect((await running[0]!).status).toBe(200);
  });

  test('a database failure is a 500, not a busy server', async () => {
    const account = await createTestAccount();
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    onTestFinished(() => logged.mockRestore());
    const broken = Object.create(db, {
      transaction: { value: () => Promise.reject(new Error('connection lost')) },
    }) as typeof db;
    const res = await sendAs(account, 'GET', '', undefined, {
      app: new Hono().route('/api', accountDataRoutes(broken)),
    });
    expect(res.status).toBe(500);
    expect(res.headers.get('Retry-After')).toBeNull();
  });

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
