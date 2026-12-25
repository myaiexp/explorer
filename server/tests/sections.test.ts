// Integration tests for the section PUT/DELETE routes on visits — round-trips and PUT body-shape validation.
import { describe, test, expect, beforeEach } from 'vitest';
import { eq } from 'drizzle-orm';
import {
  createTestAccount,
  db,
  insertTrip,
  MISSING_ACCOUNT,
  resetRateLimiter,
  sendAs,
  storedIds,
  truncateAll,
  VISIT_BODY,
  type TestAccount,
} from './helpers.js';
import { schema } from '../src/db.js';
import { visitPayload } from './sections-fixtures.js';

beforeEach(async () => {
  await truncateAll();
  resetRateLimiter();
});

describe('PUT /:username/visits/:id', () => {
  test('upserts (insert then update)', async () => {
    const account = await createTestAccount();
    const id = 'v-uuid-1';

    await sendAs(account, 'PUT', `/visits/${id}`, visitPayload(id, 5));

    await sendAs(account, 'PUT', `/visits/${id}`, visitPayload(id, 7));

    const rows = await db.select().from(schema.visits).where(eq(schema.visits.id, id));
    expect(rows).toHaveLength(1);
    expect(rows[0].distance).toBe(7);
  });

  test('returns 204', async () => {
    const account = await createTestAccount();
    const id = 'v-uuid-2';
    const res = await sendAs(account, 'PUT', `/visits/${id}`, visitPayload(id));
    expect(res.status).toBe(204);
  });

  test('returns 401 when no matching account exists (no existence oracle)', async () => {
    const res = await sendAs(MISSING_ACCOUNT, 'PUT', '/visits/v-1', visitPayload('v-1'));
    expect(res.status).toBe(401);
  });

  test('returns 400 when required fields missing', async () => {
    const account = await createTestAccount();
    const res = await sendAs(account, 'PUT', '/visits/v-bad', { date: '2026-04-27T10:00:00Z' });
    expect(res.status).toBe(400);
  });
});

// The visits route persists eight optional/nullable columns
// (startLabel, destName, poiCategory, tripMode, routeCoords [jsonb],
// routeDuration, returnRouteCoords [jsonb], returnRouteDuration). The fake-DB
// suite only asserts buildRow's output; nothing wrote them through the real
// route and read them back through Postgres + the GET serializer. These pin the
// actual round-trip: PUT → DB → GET /api/:username.
describe('visits optional fields round-trip', () => {
  const routeCoords = [
    [60.0, 25.0],
    [60.05, 25.05],
    [60.1, 25.1],
  ];
  const returnRouteCoords = [
    [60.1, 25.1],
    [60.05, 25.05],
    [60.0, 25.0],
  ];

  const readBackVisit = async (account: TestAccount, id: string) => {
    const res = await sendAs(account, 'GET', '');
    expect(res.status).toBe(200);
    const body = (await res.json()) as { visits: Record<string, unknown>[] };
    const visit = body.visits.find((v) => v.id === id);
    expect(visit, `visit ${id} should be present after PUT`).toBeDefined();
    return visit!;
  };

  test('populated optional fields survive write then read back', async () => {
    const account = await createTestAccount();
    const id = 'v-rt-1';

    const payload = {
      id,
      ...VISIT_BODY,
      startLabel: 'Home dock',
      destName: 'Hidden Lake',
      poiCategory: 'nature',
      tripMode: 'round',
      routeCoords,
      routeDuration: 1800,
      returnRouteCoords,
      returnRouteDuration: 1750,
    };

    const put = await sendAs(account, 'PUT', `/visits/${id}`, payload);
    expect(put.status).toBe(204);

    const visit = await readBackVisit(account, id);
    expect(visit.startLabel).toBe('Home dock');
    expect(visit.destName).toBe('Hidden Lake');
    expect(visit.poiCategory).toBe('nature');
    expect(visit.tripMode).toBe('round');
    expect(visit.routeCoords).toEqual(routeCoords); // jsonb array preserved
    expect(visit.routeDuration).toBe(1800);
    expect(visit.returnRouteCoords).toEqual(returnRouteCoords);
    expect(visit.returnRouteDuration).toBe(1750);
  });

  test('omitted optional fields read back as null', async () => {
    const account = await createTestAccount();
    const id = 'v-rt-2';

    // VISIT_BODY carries only the required fields — every optional one is absent.
    const put = await sendAs(account, 'PUT', `/visits/${id}`, { id, ...VISIT_BODY });
    expect(put.status).toBe(204);

    const visit = await readBackVisit(account, id);
    expect(visit.startLabel).toBeNull();
    expect(visit.destName).toBeNull();
    expect(visit.poiCategory).toBeNull();
    expect(visit.tripMode).toBeNull();
    expect(visit.routeCoords).toBeNull();
    expect(visit.routeDuration).toBeNull();
    expect(visit.returnRouteCoords).toBeNull();
    expect(visit.returnRouteDuration).toBeNull();
  });
});

describe('DELETE /:username/visits/:id', () => {
  test('removes only that row', async () => {
    const account = await createTestAccount();
    const id1 = 'v-del-1';
    const id2 = 'v-del-2';

    await insertTrip(schema.visits, account.username, id1);
    await insertTrip(schema.visits, account.username, id2);

    const res = await sendAs(account, 'DELETE', `/visits/${id1}`);
    expect(res.status).toBe(204);

    expect((await storedIds(account.username)).visits).toEqual([id2]);
  });

  test('returns 401 when no matching account exists (no existence oracle)', async () => {
    const res = await sendAs(MISSING_ACCOUNT, 'DELETE', '/visits/v-1');
    expect(res.status).toBe(401);
  });

  // For an existing user, DELETE on an id that matches no row is a
  // silent no-op: the handler issues an unconditional delete-where(id ∧ username)
  // and returns 204 regardless of how many rows matched. Pin that 204, and that
  // it doesn't error or touch the user's other rows.
  test('returns 204 no-op for a non-existent visit id (existing user)', async () => {
    const account = await createTestAccount();
    const survivorId = 'v-survivor';
    await insertTrip(schema.visits, account.username, survivorId);

    const res = await sendAs(account, 'DELETE', '/visits/does-not-exist');
    expect(res.status).toBe(204);

    // the unrelated existing row is untouched
    expect((await storedIds(account.username)).visits).toEqual([survivorId]);
  });
});

// The PUT handler is generic over all four sections: parse JSON (→ 400 'Invalid
// JSON' on failure), then reject any non-object body (→ 400 'Body must be an
// object', e.g. a JSON array). Both branches sit before buildRow, so exercising
// them on one section (visits) covers the shared path for all of them.
describe('PUT body-shape validation (generic across sections)', () => {
  test("returns 400 'Invalid JSON' for an unparseable body", async () => {
    const account = await createTestAccount();
    const res = await sendAs(account, 'PUT', '/visits/v-badjson', undefined, { rawBody: 'not-json' });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid JSON' });
  });

  test("returns 400 'Body must be an object' for a JSON array body", async () => {
    const account = await createTestAccount();
    const res = await sendAs(account, 'PUT', '/visits/v-array', undefined, { rawBody: '[]' });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Body must be an object' });
  });
});
