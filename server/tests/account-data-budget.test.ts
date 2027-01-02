// GET /:username favorite-payload keep window + geometry=full size cap
import { describe, test, expect } from 'vitest';
import { sql } from 'drizzle-orm';
import { createTestAccount, dayStamp, db, installServerLifecycle, sendAs } from './helpers.js';
import { schema } from '../src/db.js';
import { FAVORITE_LIGHT_KEYS, GET_GEOMETRY_KEEP } from '../src/lib/limits.js';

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

async function insertFavoriteWithPayload(
  username: string,
  id: string,
  payload: Record<string, unknown>,
  updatedAt: string,
): Promise<void> {
  await db.insert(schema.favorites).values({
    id,
    username,
    payload,
    updatedAt: new Date(updatedAt),
  });
}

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
      await insertFavoriteWithPayload(account.username, `f-geo-${i}`, SMALL_PAYLOAD, dayStamp(i));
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
    await insertFavoriteWithPayload(account.username, 'f-few-1', FAT_PAYLOAD, '2026-04-01T10:00:00.000Z');
    await insertFavoriteWithPayload(account.username, 'f-few-2', FAT_PAYLOAD, '2026-04-02T10:00:00.000Z');

    const res = await sendAs(account, 'GET', '');
    const body = await res.json() as { favorites: Array<{ payload: Record<string, unknown> }> };
    expect(body.favorites).toHaveLength(2);
    expect(body.favorites.every((f) => f.payload.blob === FAT_BLOB)).toBe(true);
  });

  test('?geometry=full with a small account still returns every favorite payload', async () => {
    const account = await createTestAccount();
    await insertFavoriteWithPayload(account.username, 'f-full-1', FAT_PAYLOAD, '2026-04-01T10:00:00.000Z');

    const res = await sendAs(account, 'GET', '?geometry=full');
    expect(res.status).toBe(200);
    const body = await res.json() as { favorites: Array<{ payload: Record<string, unknown> }> };
    expect(body.favorites[0].payload.blob).toBe(FAT_BLOB);
    expect(body.favorites[0].payload.routeCoords).toEqual(COORDS);
  });

  test('?geometry=full returns 413 when stored jsonb exceeds GET_SNAPSHOT_MAX_BYTES', async () => {
    const account = await createTestAccount();
    // 25 × ~400 KB uncompressed JSON > 8 MiB, without going through drizzle row-by-row.
    await db.execute(sql`
      INSERT INTO favorites (id, username, payload)
      SELECT 'fat-' || g::text, ${account.username}, jsonb_build_object('blob', repeat('x', 400000))
      FROM generate_series(1, 25) AS g
    `);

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
