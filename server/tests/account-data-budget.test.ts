// GET /:username — favorite keep window and order, the exact snapshot byte budget, and the geometry=full 413
import { describe, test, expect } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import {
  createTestAccount,
  dayStamp,
  db,
  insertFavorite,
  insertTripsSql,
  installServerLifecycle,
  seedFatFavorites,
  sendAs,
} from './helpers.js';
import { schema } from '../src/db.js';
import { FAVORITE_LIGHT_KEYS, GET_GEOMETRY_KEEP, GET_SNAPSHOT_MAX_BYTES } from '../src/lib/limits.js';
import { estimateStoredSnapshotBytes } from '../src/lib/snapshot-size.js';
import { MAX_NAME_LEN } from '../src/lib/validate-fields.js';

installServerLifecycle();

const COORDS = [[60.0, 25.0], [60.1, 25.1]] as [number, number][];
const FAT_BLOB = 'x'.repeat(400_000);
const FAT_PAYLOAD = {
  destLat: 60.2,
  destLng: 25.2,
  destName: 'Fat park',
  routeCoords: COORDS,
  blob: FAT_BLOB,
};

// Small enough that a whole keep window of them is far below GET_SNAPSHOT_MAX_BYTES.
const SMALL_BLOB = 'x'.repeat(1_000);
const SMALL_PAYLOAD = { ...FAT_PAYLOAD, blob: SMALL_BLOB };

describe('GET /api/:username favorite payload budget', () => {
  test('light keys are bookmark scalars — no route geometry, no catch-all blob', () => {
    expect(FAVORITE_LIGHT_KEYS).toContain('destLat');
    expect(FAVORITE_LIGHT_KEYS).not.toContain('routeCoords');
    expect(FAVORITE_LIGHT_KEYS).not.toContain('returnRouteCoords');
    expect(FAVORITE_LIGHT_KEYS).not.toContain('blob');
  });

  test('with bytes to spare, the newest GET_GEOMETRY_KEEP favorites keep their fat keys and older ones lose them', async () => {
    const account = await createTestAccount();
    const total = GET_GEOMETRY_KEEP + 2;
    for (let i = 0; i < total; i++) {
      await insertFavorite(account.username, `f-geo-${i}`, { payload: SMALL_PAYLOAD, updatedAt: new Date(dayStamp(i)) });
    }

    const res = await sendAs(account, 'GET', '');
    expect(res.status).toBe(200);
    const body = await res.json() as {
      favorites: Array<{ id: string; payload: Record<string, unknown> | null }>;
    };
    expect(body.favorites).toHaveLength(total);

    const byId = Object.fromEntries(body.favorites.map((f) => [f.id, f]));
    const oldestKept = total - GET_GEOMETRY_KEEP;
    expect(byId[`f-geo-${total - 1}`].payload).toEqual(SMALL_PAYLOAD);
    expect(byId[`f-geo-${oldestKept}`].payload).toEqual(SMALL_PAYLOAD);

    const light = { destLat: 60.2, destLng: 25.2, destName: 'Fat park' };
    expect(byId[`f-geo-${oldestKept - 1}`].payload).toEqual(light);
    expect(byId['f-geo-0'].payload).toEqual(light);
  });

  test('a few favorites within both the row window and the byte budget keep every payload', async () => {
    const account = await createTestAccount();
    await insertFavorite(account.username, 'f-few-1', { payload: FAT_PAYLOAD, updatedAt: new Date('2026-04-01T10:00:00.000Z') });
    await insertFavorite(account.username, 'f-few-2', { payload: FAT_PAYLOAD, updatedAt: new Date('2026-04-02T10:00:00.000Z') });

    const res = await sendAs(account, 'GET', '');
    const body = await res.json() as { favorites: Array<{ payload: Record<string, unknown> }> };
    expect(body.favorites).toHaveLength(2);
    expect(body.favorites.every((f) => f.payload.blob === FAT_BLOB)).toBe(true);
  });

  test('?geometry=full with a small account still returns every favorite payload', async () => {
    const account = await createTestAccount();
    await insertFavorite(account.username, 'f-full-1', { payload: FAT_PAYLOAD, updatedAt: new Date('2026-04-01T10:00:00.000Z') });

    const res = await sendAs(account, 'GET', '?geometry=full');
    expect(res.status).toBe(200);
    const body = await res.json() as { favorites: Array<{ payload: Record<string, unknown> }> };
    expect(body.favorites[0].payload.blob).toBe(FAT_BLOB);
    expect(body.favorites[0].payload.routeCoords).toEqual(COORDS);
  });

  test('?geometry=full returns 413 when stored jsonb exceeds GET_SNAPSHOT_MAX_BYTES', async () => {
    const account = await createTestAccount();
    // 25 × ~400 KB uncompressed JSON > 8 MiB.
    await seedFatFavorites(account.username, 25, 400_000);

    const res = await sendAs(account, 'GET', '?geometry=full');
    expect(res.status).toBe(413);
    const body = await res.json() as { error: string };
    expect(body.error).toMatch(/exceeds maximum size/i);

    // Default GET must still succeed — the init path cannot 413 a bound account.
    const light = await sendAs(account, 'GET', '');
    expect(light.status).toBe(200);
    const lightBody = await light.json() as { favorites: unknown[] };
    expect(lightBody.favorites).toHaveLength(25);
  });
});

describe('GET /api/:username at the exact byte budget', () => {
  // One visit whose text and jsonb columns measure `bytes` together.
  async function seedVisitOf(username: string, bytes: number): Promise<void> {
    const text = (length: number) => sql`to_jsonb(repeat('x', ${length}::int))`;
    await insertTripsSql(schema.visits, username, 1, { id: 'edge', routeCoords: text(0) });
    const rest = bytes - await estimateStoredSnapshotBytes(db, username);
    await db.update(schema.visits).set({ routeCoords: text(rest) }).where(eq(schema.visits.username, username));
    expect(await estimateStoredSnapshotBytes(db, username)).toBe(bytes);
  }

  test.each([
    ['a row that fills it is returned whole', 0, true, 200],
    ['a row one byte over it is stripped', 1, false, 413],
  ] as const)('%s', async (_name, over, whole, fullStatus) => {
    const account = await createTestAccount();
    await seedVisitOf(account.username, GET_SNAPSHOT_MAX_BYTES + over);

    const { visits } = await (await sendAs(account, 'GET', '')).json() as { visits: Array<{ routeCoords: unknown }> };
    expect(visits).toHaveLength(1);
    expect(visits[0]!.routeCoords !== null).toBe(whole);
    expect((await sendAs(account, 'GET', '?geometry=full')).status).toBe(fullStatus);
  });
});

describe('GET /api/:username favorites list', () => {
  test('is newest first, and a stripped favorite keeps names up to the stored limit', async () => {
    const account = await createTestAccount();
    const names = { destName: 'x'.repeat(MAX_NAME_LEN), startLabel: 'y'.repeat(MAX_NAME_LEN + 1) };
    await insertFavorite(account.username, 'oldest', { payload: names, updatedAt: new Date('2025-01-01') });
    for (let i = 0; i < GET_GEOMETRY_KEEP; i++) {
      await insertFavorite(account.username, `f-${i}`, { payload: {}, updatedAt: new Date(dayStamp(i)) });
    }

    const { favorites } = await (await sendAs(account, 'GET', '')).json() as {
      favorites: Array<{ id: string; payload: Record<string, unknown> }>;
    };
    const newestFirst = Array.from({ length: GET_GEOMETRY_KEEP }, (_, i) => `f-${GET_GEOMETRY_KEEP - 1 - i}`);
    expect(favorites.map((f) => f.id)).toEqual([...newestFirst, 'oldest']);
    expect(favorites.at(-1)!.payload).toEqual({ destName: names.destName });
  });
});
