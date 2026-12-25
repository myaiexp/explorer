// Integration tests for GET /api/:username — the four-section snapshot, geometry trimming and auth.
import { describe, test, expect, beforeEach } from 'vitest';
import {
  createTestAccount,
  dayStamp,
  db,
  insertTestFavorite,
  insertTestVisit,
  insertTrip,
  MISSING_ACCOUNT,
  resetRateLimiter,
  sendAs,
  truncateAll,
} from './helpers.js';
import { schema } from '../src/db.js';
import { GET_GEOMETRY_KEEP } from '../src/lib/limits.js';

beforeEach(async () => {
  await truncateAll();
  resetRateLimiter();
});

describe('GET /api/:username', () => {
  test('returns all four sections with camelCase keys', async () => {
    const account = await createTestAccount();
    await insertTestVisit(account.username);

    const res = await sendAs(account, 'GET', '');
    expect(res.status).toBe(200);
    const body = await res.json() as {
      visits: unknown[];
      favorites: unknown[];
      savedLocations: unknown[];
      history: unknown[];
    };

    expect(body).toHaveProperty('visits');
    expect(body).toHaveProperty('favorites');
    expect(body).toHaveProperty('savedLocations');
    expect(body).toHaveProperty('history');

    expect(body.visits).toHaveLength(1);
    expect(body.favorites).toHaveLength(0);
    expect(body.savedLocations).toHaveLength(0);
    expect(body.history).toHaveLength(0);

    // Verify camelCase keys on visit row
    const visit = body.visits[0] as Record<string, unknown>;
    expect(visit).toHaveProperty('startLat');
    expect(visit).toHaveProperty('startLng');
    expect(visit).toHaveProperty('destLat');
    expect(visit).toHaveProperty('destLng');
    expect(visit).toHaveProperty('username');
  });

  // A fully-populated visit pins the COMPLETE response shape: every column in
  // schema.ts's visits table round-trips with its stored value, and the row has
  // exactly those keys — so a DB column rename or a dropped select() field fails
  // here instead of silently shipping a partial row (audit).
  test('a visit row returns every schema.visits column with the stored value', async () => {
    const account = await createTestAccount();
    const full = {
      id: 'full-visit-1',
      username: account.username,
      date: '2026-04-27T10:00:00.000Z',
      startLat: 60.1699,
      startLng: 24.9384,
      startLabel: 'Home',
      destLat: 60.2055,
      destLng: 24.6559,
      destName: 'Forest trail',
      poiCategory: 'nature',
      tripMode: 'round',
      distance: 7.5,
      routeCoords: [[60.1699, 24.9384], [60.2055, 24.6559]],
      routeDuration: 5400,
      returnRouteCoords: [[60.2055, 24.6559], [60.1699, 24.9384]],
      returnRouteDuration: 5200,
    };
    await db.insert(schema.visits).values(full);

    const res = await sendAs(account, 'GET', '');
    expect(res.status).toBe(200);
    const body = await res.json() as { visits: Record<string, unknown>[] };
    expect(body.visits).toHaveLength(1);
    const v = body.visits[0];

    expect(v.id).toBe(full.id);
    expect(v.username).toBe(account.username);
    // date/updatedAt are timestamptz columns — compare by instant, not by the
    // exact string the pg driver formats them as.
    expect(new Date(v.date as string).getTime()).toBe(new Date(full.date).getTime());
    expect(v.startLat).toBe(full.startLat);
    expect(v.startLng).toBe(full.startLng);
    expect(v.startLabel).toBe(full.startLabel);
    expect(v.destLat).toBe(full.destLat);
    expect(v.destLng).toBe(full.destLng);
    expect(v.destName).toBe(full.destName);
    expect(v.poiCategory).toBe(full.poiCategory);
    expect(v.tripMode).toBe(full.tripMode);
    expect(v.distance).toBe(full.distance);
    expect(v.routeCoords).toEqual(full.routeCoords);
    expect(v.routeDuration).toBe(full.routeDuration);
    expect(v.returnRouteCoords).toEqual(full.returnRouteCoords);
    expect(v.returnRouteDuration).toBe(full.returnRouteDuration);
    expect(typeof v.updatedAt).toBe('string');
    expect(Number.isNaN(new Date(v.updatedAt as string).getTime())).toBe(false);

    // Exact key set — adding/renaming/dropping a visits column breaks this.
    expect(Object.keys(v).sort()).toEqual([
      'date', 'destLat', 'destLng', 'destName', 'distance', 'id',
      'poiCategory', 'returnRouteCoords', 'returnRouteDuration', 'routeCoords',
      'routeDuration', 'startLabel', 'startLat', 'startLng', 'tripMode',
      'updatedAt', 'username',
    ]);
  });

  test('returns empty arrays when user has no data', async () => {
    const account = await createTestAccount();
    const res = await sendAs(account, 'GET', '');
    expect(res.status).toBe(200);
    const body = await res.json() as {
      visits: unknown[];
      favorites: unknown[];
      savedLocations: unknown[];
      history: unknown[];
    };
    expect(body.visits).toEqual([]);
    expect(body.favorites).toEqual([]);
    expect(body.savedLocations).toEqual([]);
    expect(body.history).toEqual([]);
  });

  test('returns all sections with data', async () => {
    const account = await createTestAccount();
    await insertTestVisit(account.username, 'v-fetch-1');
    await insertTestFavorite(account.username, 'f-fetch-1');
    await db.insert(schema.savedLocations).values({ id: 'sl-fetch-1', username: account.username, label: 'Home', value: '60,25' });
    await insertTrip(schema.history, account.username, 'h-fetch-1');

    const res = await sendAs(account, 'GET', '');
    expect(res.status).toBe(200);
    const body = await res.json() as {
      visits: unknown[];
      favorites: unknown[];
      savedLocations: unknown[];
      history: unknown[];
    };
    expect(body.visits).toHaveLength(1);
    expect(body.favorites).toHaveLength(1);
    expect(body.savedLocations).toHaveLength(1);
    expect(body.history).toHaveLength(1);
  });
});

const COORDS = [[60.0, 25.0], [60.1, 25.1]] as [number, number][];
const RETURN_COORDS = [[60.1, 25.1], [60.0, 25.0]] as [number, number][];
const GEOMETRY = { routeCoords: COORDS, returnRouteCoords: RETURN_COORDS };

describe('GET /api/:username geometry-light snapshot (finding #7278)', () => {
  test('omits polylines on visits older than GET_GEOMETRY_KEEP, keeps them on the newest', async () => {
    const account = await createTestAccount();
    const total = GET_GEOMETRY_KEEP + 2;
    for (let i = 0; i < total; i++) {
      await insertTrip(schema.visits, account.username, `v-geo-${i}`, { date: dayStamp(i), ...GEOMETRY });
    }

    const res = await sendAs(account, 'GET', '');
    expect(res.status).toBe(200);
    const body = await res.json() as { visits: Array<{ id: string; routeCoords: unknown; returnRouteCoords: unknown }> };
    expect(body.visits).toHaveLength(total);

    const byId = Object.fromEntries(body.visits.map((v) => [v.id, v]));
    // Newest GET_GEOMETRY_KEEP by date (v-geo-50, v-geo-51 for keep=50, total=52)
    expect(byId[`v-geo-${total - 1}`].routeCoords).toEqual(COORDS);
    expect(byId[`v-geo-${total - 1}`].returnRouteCoords).toEqual(RETURN_COORDS);
    expect(byId[`v-geo-${total - GET_GEOMETRY_KEEP}`].routeCoords).toEqual(COORDS);
    // Older than the keep window — metadata only, jsonb never sent.
    expect(byId['v-geo-0'].routeCoords).toBeNull();
    expect(byId['v-geo-0'].returnRouteCoords).toBeNull();
    expect(byId['v-geo-1'].routeCoords).toBeNull();
  });

  test('history uses the same keep window as visits', async () => {
    const account = await createTestAccount();
    const total = GET_GEOMETRY_KEEP + 1;
    for (let i = 0; i < total; i++) {
      await insertTrip(schema.history, account.username, `h-geo-${i}`, { date: dayStamp(i), ...GEOMETRY });
    }

    const res = await sendAs(account, 'GET', '');
    expect(res.status).toBe(200);
    const body = await res.json() as { history: Array<{ id: string; routeCoords: unknown }> };
    const byId = Object.fromEntries(body.history.map((v) => [v.id, v]));
    expect(byId[`h-geo-${total - 1}`].routeCoords).toEqual(COORDS);
    expect(byId['h-geo-0'].routeCoords).toBeNull();
  });

  test('?geometry=full returns polylines on every visit (cloud archive)', async () => {
    const account = await createTestAccount();
    const total = GET_GEOMETRY_KEEP + 1;
    for (let i = 0; i < total; i++) {
      await insertTrip(schema.visits, account.username, `v-full-${i}`, { date: dayStamp(i), ...GEOMETRY });
    }

    const res = await sendAs(account, 'GET', '?geometry=full');
    expect(res.status).toBe(200);
    const body = await res.json() as { visits: Array<{ id: string; routeCoords: unknown }> };
    expect(body.visits).toHaveLength(total);
    expect(body.visits.every((v) => JSON.stringify(v.routeCoords) === JSON.stringify(COORDS))).toBe(true);
  });

  test('a section at or under GET_GEOMETRY_KEEP keeps every polyline', async () => {
    const account = await createTestAccount();
    await insertTrip(schema.visits, account.username, 'v-few-1', { date: '2026-04-01T10:00:00.000Z', ...GEOMETRY });
    await insertTrip(schema.visits, account.username, 'v-few-2', { date: '2026-04-02T10:00:00.000Z', ...GEOMETRY });

    const res = await sendAs(account, 'GET', '');
    const body = await res.json() as { visits: Array<{ routeCoords: unknown }> };
    expect(body.visits).toHaveLength(2);
    expect(body.visits.every((v) => v.routeCoords !== null)).toBe(true);
  });
});

describe('GET /api/:username auth', () => {
  test('401 when no Authorization header is sent', async () => {
    const account = await createTestAccount();
    const res = await sendAs({ username: account.username }, 'GET', '');
    expect(res.status).toBe(401);
    const body = await res.json() as { error: string };
    expect(body).toHaveProperty('error');
  });

  test('401 when the token is wrong', async () => {
    const account = await createTestAccount();
    const res = await sendAs({ username: account.username, token: 'not-the-real-token' }, 'GET', '');
    expect(res.status).toBe(401);
  });

  test('401 (not 404) for a non-existent account — no existence oracle', async () => {
    // A missing account and a wrong token must be indistinguishable, so the
    // endpoint cannot be used to enumerate which usernames exist.
    const res = await sendAs(MISSING_ACCOUNT, 'GET', '');
    expect(res.status).toBe(401);

    const account = await createTestAccount();
    const wrongTokenRealUser = await sendAs({ username: account.username, token: 'wrong' }, 'GET', '');
    const missingUser = await sendAs({ username: 'also-missing-12', token: account.token }, 'GET', '');
    expect(wrongTokenRealUser.status).toBe(missingUser.status);
    expect(wrongTokenRealUser.status).toBe(401);
  });

  test('accepts the token via the X-Account-Token fallback header', async () => {
    const account = await createTestAccount();
    const res = await sendAs({ username: account.username }, 'GET', '', undefined, {
      headers: { 'X-Account-Token': account.token },
    });
    expect(res.status).toBe(200);
  });
});
