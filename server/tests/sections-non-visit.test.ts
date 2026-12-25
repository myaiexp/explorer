// Integration tests for the favorites, saved-locations and history PUT/DELETE routes.
import { describe, test, expect, beforeEach } from 'vitest';
import { eq } from 'drizzle-orm';
import {
  createTestAccount,
  db,
  insertTrip,
  MISSING_ACCOUNT,
  resetRateLimiter,
  sendAs,
  truncateAll,
} from './helpers.js';
import { schema } from '../src/db.js';
import { visitPayload } from './sections-fixtures.js';

beforeEach(async () => {
  await truncateAll();
  resetRateLimiter();
});

describe('favorites', () => {
  test('PUT upserts favorite', async () => {
    const account = await createTestAccount();
    const id = 'fav-1';
    const payload = { name: 'Park', lat: 60.1, lng: 25.1 };

    const r1 = await sendAs(account, 'PUT', `/favorites/${id}`, { payload });
    expect(r1.status).toBe(204);

    const newPayload = { name: 'Updated Park', lat: 60.2, lng: 25.2 };
    await sendAs(account, 'PUT', `/favorites/${id}`, { payload: newPayload });

    const rows = await db.select().from(schema.favorites).where(eq(schema.favorites.id, id));
    expect(rows).toHaveLength(1);
    expect((rows[0].payload as { name: string }).name).toBe('Updated Park');
  });

  test('DELETE removes favorite', async () => {
    const account = await createTestAccount();
    const id = 'fav-del-1';
    await db.insert(schema.favorites).values({ id, username: account.username, payload: { name: 'X' } });
    const res = await sendAs(account, 'DELETE', `/favorites/${id}`);
    expect(res.status).toBe(204);
    const rows = await db.select().from(schema.favorites).where(eq(schema.favorites.id, id));
    expect(rows).toHaveLength(0);
  });

  test('PUT favorites returns 401 when no matching account exists (no existence oracle)', async () => {
    const res = await sendAs(MISSING_ACCOUNT, 'PUT', '/favorites/f-1', { payload: {} });
    expect(res.status).toBe(401);
  });

  test('DELETE favorites returns 401 when no matching account exists (no existence oracle)', async () => {
    const res = await sendAs(MISSING_ACCOUNT, 'DELETE', '/favorites/f-1');
    expect(res.status).toBe(401);
  });

  // buildRow uses `body.payload !== undefined ? body.payload : body` — a wrapper
  // key is optional, and its absence is a deliberate passthrough (the client PUTs
  // the favorite object directly; see toggleFavorite). Pin both branches
  // so a refactor can't silently change what gets persisted.
  test('PUT favorites with a { payload } wrapper stores the wrapped value', async () => {
    const account = await createTestAccount();
    const id = 'fav-wrap';
    const res = await sendAs(account, 'PUT', `/favorites/${id}`, { payload: { name: 'Park' } });
    expect(res.status).toBe(204);

    const rows = await db.select().from(schema.favorites).where(eq(schema.favorites.id, id));
    expect(rows).toHaveLength(1);
    expect(rows[0].payload).toEqual({ name: 'Park' });
  });

  test('PUT favorites with no payload key stores the whole body as the payload', async () => {
    const account = await createTestAccount();
    const id = 'fav-nowrap';
    const res = await sendAs(account, 'PUT', `/favorites/${id}`, { name: 'Park' });
    expect(res.status).toBe(204);

    const rows = await db.select().from(schema.favorites).where(eq(schema.favorites.id, id));
    expect(rows).toHaveLength(1);
    expect(rows[0].payload).toEqual({ name: 'Park' });
  });
});

describe('saved-locations', () => {
  test('PUT upserts saved location', async () => {
    const account = await createTestAccount();
    const id = 'sl-1';

    await sendAs(account, 'PUT', `/saved-locations/${id}`, { label: 'Home', value: '60.1,25.1' });
    await sendAs(account, 'PUT', `/saved-locations/${id}`, { label: 'Home Updated', value: '60.2,25.2' });

    const rows = await db.select().from(schema.savedLocations).where(eq(schema.savedLocations.id, id));
    expect(rows).toHaveLength(1);
    expect(rows[0].label).toBe('Home Updated');
  });

  test('DELETE removes saved location', async () => {
    const account = await createTestAccount();
    const id = 'sl-del-1';
    await db.insert(schema.savedLocations).values({ id, username: account.username, label: 'Work', value: '60.0,24.9' });
    const res = await sendAs(account, 'DELETE', `/saved-locations/${id}`);
    expect(res.status).toBe(204);
    const rows = await db.select().from(schema.savedLocations).where(eq(schema.savedLocations.id, id));
    expect(rows).toHaveLength(0);
  });

  test('PUT saved-locations returns 400 when label missing', async () => {
    const account = await createTestAccount();
    const res = await sendAs(account, 'PUT', '/saved-locations/sl-bad', { value: '60.0,25.0' });
    expect(res.status).toBe(400);
  });

  test('PUT saved-locations returns 400 when value missing', async () => {
    const account = await createTestAccount();
    const res = await sendAs(account, 'PUT', '/saved-locations/sl-bad-2', { label: 'Home' });
    expect(res.status).toBe(400);
  });

  test('PUT saved-locations returns 401 when no matching account exists (no existence oracle)', async () => {
    const res = await sendAs(MISSING_ACCOUNT, 'PUT', '/saved-locations/sl-1', { label: 'Home', value: '60.1,25.1' });
    expect(res.status).toBe(401);
  });

  test('DELETE saved-locations returns 401 when no matching account exists (no existence oracle)', async () => {
    const res = await sendAs(MISSING_ACCOUNT, 'DELETE', '/saved-locations/sl-1');
    expect(res.status).toBe(401);
  });
});

describe('history', () => {
  test('PUT upserts history row', async () => {
    const account = await createTestAccount();
    const id = 'h-1';

    await sendAs(account, 'PUT', `/history/${id}`, visitPayload(id, 3));
    await sendAs(account, 'PUT', `/history/${id}`, visitPayload(id, 9));

    const rows = await db.select().from(schema.history).where(eq(schema.history.id, id));
    expect(rows).toHaveLength(1);
    expect(rows[0].distance).toBe(9);
  });

  test('DELETE removes history row', async () => {
    const account = await createTestAccount();
    const id = 'h-del-1';
    await insertTrip(schema.history, account.username, id);
    const res = await sendAs(account, 'DELETE', `/history/${id}`);
    expect(res.status).toBe(204);
    const rows = await db.select().from(schema.history).where(eq(schema.history.id, id));
    expect(rows).toHaveLength(0);
  });

  // History shares validateTripRow with visits, so the same required-field set
  // (date/startLat/startLng/destLat/destLng/distance) gates the upsert.
  test('PUT history returns 400 when required fields missing', async () => {
    const account = await createTestAccount();
    const res = await sendAs(account, 'PUT', '/history/h-bad', { date: '2026-04-27T10:00:00Z' });
    expect(res.status).toBe(400);
  });

  test('PUT history returns 401 when no matching account exists (no existence oracle)', async () => {
    const res = await sendAs(MISSING_ACCOUNT, 'PUT', '/history/h-1', visitPayload('h-1', 3));
    expect(res.status).toBe(401);
  });

  test('DELETE history returns 401 when no matching account exists (no existence oracle)', async () => {
    const res = await sendAs(MISSING_ACCOUNT, 'DELETE', '/history/h-1');
    expect(res.status).toBe(401);
  });
});
