// Integration tests for the section PUT/DELETE routes — round-trips, owner scoping and row caps.
import { describe, test, expect, beforeEach } from 'vitest';
import { eq, and, sql } from 'drizzle-orm';
import {
  createTestAccount,
  db,
  insertTrip,
  makeVisit,
  MISSING_ACCOUNT,
  resetRateLimiter,
  sendAs,
  truncateAll,
  VISIT_BODY,
  type TestAccount,
} from './helpers.js';
import { schema } from '../src/db.js';
import { MAX_ROWS_PER_SECTION } from '../src/lib/limits.js';

beforeEach(async () => {
  await truncateAll();
  resetRateLimiter();
});

const visitPayload = (id: string, distance = 5) => ({ ...makeVisit(id), distance });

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

// audit #3170 — the visits route persists eight optional/nullable columns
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

    const remaining = await db.select().from(schema.visits).where(eq(schema.visits.username, account.username));
    expect(remaining).toHaveLength(1);
    expect(remaining[0].id).toBe(id2);
  });

  test('returns 401 when no matching account exists (no existence oracle)', async () => {
    const res = await sendAs(MISSING_ACCOUNT, 'DELETE', '/visits/v-1');
    expect(res.status).toBe(401);
  });

  // audit #3169 — for an existing user, DELETE on an id that matches no row is a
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
    const remaining = await db.select().from(schema.visits).where(eq(schema.visits.username, account.username));
    expect(remaining).toHaveLength(1);
    expect(remaining[0].id).toBe(survivorId);
  });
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

  // History shares buildTripBase with visits, so the same required-field set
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

// audit #4832/#4855 — the section id is unique only WITHIN an account (composite
// PK (username, id)), not globally. accountAuth proves the caller owns :username,
// but nothing tied the row id to that owner, so a PUT of an id owned by another
// account used to conflict on the global id and silently rewrite the victim's row
// (and hand the writer a 204 for a row that never appeared under their account).
// This fires non-adversarially too: two accounts importing the same shared
// walks-export JSON preserve identical ids. These pin per-owner isolation.
describe('cross-account id isolation (PUT is owner-scoped)', () => {
  test("PUT of another account's id creates a new owned row and never touches the victim", async () => {
    const victim = await createTestAccount();
    const attacker = await createTestAccount();
    const id = 'shared-uuid';

    // Victim writes their row first.
    const v = await sendAs(victim, 'PUT', `/visits/${id}`, visitPayload(id, 5));
    expect(v.status).toBe(204);

    // Attacker PUTs the SAME id under their own account with different data.
    const a = await sendAs(attacker, 'PUT', `/visits/${id}`, visitPayload(id, 999));
    expect(a.status).toBe(204);

    // The victim's row is untouched — same owner, same data.
    const victimRow = await db
      .select()
      .from(schema.visits)
      .where(and(eq(schema.visits.id, id), eq(schema.visits.username, victim.username)));
    expect(victimRow).toHaveLength(1);
    expect(victimRow[0].distance).toBe(5);

    // The attacker got their OWN row (not a silent no-op / lost write).
    const attackerRow = await db
      .select()
      .from(schema.visits)
      .where(and(eq(schema.visits.id, id), eq(schema.visits.username, attacker.username)));
    expect(attackerRow).toHaveLength(1);
    expect(attackerRow[0].distance).toBe(999);

    // Two distinct rows share the id — one per owner.
    const all = await db.select().from(schema.visits).where(eq(schema.visits.id, id));
    expect(all).toHaveLength(2);
  });

  // The conflict set must bump updatedAt so the client's last-write-wins merge
  // (sync-sections.js) can order an update after the row's original insert.
  test('a genuine update bumps updatedAt', async () => {
    const account = await createTestAccount();
    const id = 'v-stamp';
    const stale = new Date('2020-01-01T00:00:00Z');

    // Seed with an explicitly old timestamp so the bump is unambiguous.
    await insertTrip(schema.visits, account.username, id, { updatedAt: stale });

    const res = await sendAs(account, 'PUT', `/visits/${id}`, visitPayload(id, 7));
    expect(res.status).toBe(204);

    const rows = await db
      .select()
      .from(schema.visits)
      .where(and(eq(schema.visits.id, id), eq(schema.visits.username, account.username)));
    expect(rows).toHaveLength(1);
    expect(rows[0].distance).toBe(7);
    expect(rows[0].updatedAt.getTime()).toBeGreaterThan(stale.getTime());
  });
});

// The DELETE handler scopes to (id ∧ username) — an authenticated caller can only
// remove their OWN rows. accountAuth proves the caller owns :username, but that
// alone wouldn't stop a DELETE of an id owned by a DIFFERENT account from wiping
// the victim's row if the WHERE dropped the username predicate. The PUT isolation
// above pinned the upsert side; this pins the delete side so the `and(id, username)`
// scoping can't silently regress. (The handler is generic across all four sections,
// so visits covers the shared path.)
describe('cross-account id isolation (DELETE is owner-scoped)', () => {
  test("DELETE of another account's id is a no-op that leaves the victim's row untouched", async () => {
    const victim = await createTestAccount();
    const attacker = await createTestAccount();
    const id = 'shared-del-uuid';

    // Victim owns a row under this id.
    await insertTrip(schema.visits, victim.username, id);

    // Attacker DELETEs the SAME id under their own account. The delete is scoped
    // to (id ∧ attacker.username), which matches nothing → a 204 no-op.
    const res = await sendAs(attacker, 'DELETE', `/visits/${id}`);
    expect(res.status).toBe(204);

    // The victim's row is byte-identical and still present — not collaterally deleted.
    const victimRow = await db
      .select()
      .from(schema.visits)
      .where(and(eq(schema.visits.id, id), eq(schema.visits.username, victim.username)));
    expect(victimRow).toHaveLength(1);
    expect(victimRow[0].distance).toBe(5);

    // And the id still exists exactly once globally (only the victim's copy).
    const all = await db.select().from(schema.visits).where(eq(schema.visits.id, id));
    expect(all).toHaveLength(1);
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

describe('PUT per-section row cap (finding #7278)', () => {
  async function fillVisits(username: string, n: number): Promise<void> {
    await db.execute(sql`
      INSERT INTO visits (id, username, date, start_lat, start_lng, dest_lat, dest_lng, distance)
      SELECT 'cap-' || g::text, ${username}, ${VISIT_BODY.date}::timestamptz, 60, 25, 60.1, 25.1, 5
      FROM generate_series(1, ${n}) AS g
    `);
  }

  test('rejects a new visit once the section is at MAX_ROWS_PER_SECTION', async () => {
    const account = await createTestAccount();
    await fillVisits(account.username, MAX_ROWS_PER_SECTION);

    const res = await sendAs(account, 'PUT', '/visits/cap-new', visitPayload('cap-new'));
    expect(res.status).toBe(409);
    const body = await res.json() as { error: string };
    expect(body.error).toMatch(String(MAX_ROWS_PER_SECTION));

    const rows = await db.select({ id: schema.visits.id }).from(schema.visits)
      .where(eq(schema.visits.username, account.username));
    expect(rows).toHaveLength(MAX_ROWS_PER_SECTION);
  });

  test('still updates an existing row when the section is at the cap', async () => {
    const account = await createTestAccount();
    await fillVisits(account.username, MAX_ROWS_PER_SECTION);

    const res = await sendAs(account, 'PUT', '/visits/cap-1', visitPayload('cap-1', 99));
    expect(res.status).toBe(204);

    const [row] = await db.select().from(schema.visits)
      .where(and(eq(schema.visits.username, account.username), eq(schema.visits.id, 'cap-1')));
    expect(row.distance).toBe(99);
  });

  // Without the account lock every request counts the rows before any of the others
  // has committed, and all of them insert.
  test('simultaneous new visits cannot pass the cap together', async () => {
    const account = await createTestAccount();
    await fillVisits(account.username, MAX_ROWS_PER_SECTION - 1);

    const responses = await Promise.all(
      Array.from({ length: 6 }, (_, i) => sendAs(account, 'PUT', `/visits/race-${i}`, visitPayload(`race-${i}`))),
    );
    expect(responses.map((r) => r.status).sort()).toEqual([204, 409, 409, 409, 409, 409]);

    const rows = await db.select({ id: schema.visits.id }).from(schema.visits)
      .where(eq(schema.visits.username, account.username));
    expect(rows).toHaveLength(MAX_ROWS_PER_SECTION);
  });

  test("one account at the cap does not block another account's insert", async () => {
    const a = await createTestAccount();
    const b = await createTestAccount();
    await fillVisits(a.username, MAX_ROWS_PER_SECTION);

    const res = await sendAs(b, 'PUT', '/visits/b-1', visitPayload('b-1'));
    expect(res.status).toBe(204);
  });
});
