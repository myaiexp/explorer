// Integration tests for the per-section row cap on PUT.
import { describe, test, expect, beforeEach } from 'vitest';
import { eq, and, sql } from 'drizzle-orm';
import {
  createTestAccount,
  db,
  resetRateLimiter,
  sendAs,
  storedIds,
  truncateAll,
  VISIT_BODY,
} from './helpers.js';
import { schema } from '../src/db.js';
import { MAX_ROWS_PER_SECTION } from '../src/lib/limits.js';
import { visitPayload } from './sections-fixtures.js';

beforeEach(async () => {
  await truncateAll();
  resetRateLimiter();
});

describe('PUT per-section row cap', () => {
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

    expect((await storedIds(account.username)).visits).toHaveLength(MAX_ROWS_PER_SECTION);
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

    expect((await storedIds(account.username)).visits).toHaveLength(MAX_ROWS_PER_SECTION);
  });

  test("one account at the cap does not block another account's insert", async () => {
    const a = await createTestAccount();
    const b = await createTestAccount();
    await fillVisits(a.username, MAX_ROWS_PER_SECTION);

    const res = await sendAs(b, 'PUT', '/visits/b-1', visitPayload('b-1'));
    expect(res.status).toBe(204);
  });
});
