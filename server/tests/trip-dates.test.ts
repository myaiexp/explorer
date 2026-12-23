// Integration tests for trip dates — what isIsoDate accepts, timestamptz must store.
import { describe, test, expect, beforeEach } from 'vitest';
import { sql } from 'drizzle-orm';
import { app, db, truncateAll, createTestAccount, authHeaders, VISIT_BODY, resetRateLimiter } from './helpers.js';
import { schema } from '../src/db.js';
import { resultRows } from '../src/lib/result-rows.js';

beforeEach(async () => {
  await truncateAll();
  resetRateLimiter();
});

async function putVisit(date: string) {
  const { username, token } = await createTestAccount();
  return app.request(`/api/${username}/visits/v1`, {
    method: 'PUT',
    body: JSON.stringify({ ...VISIT_BODY, id: 'v1', date }),
    headers: { 'content-type': 'application/json', ...authHeaders(token) },
  });
}

// A 500 here is worse than a 400: the client's sync queue retries a 5xx forever,
// so one unstorable row would hold back every later change.
describe('PUT visit date', () => {
  test.each([
    '2026-02-30',
    '2026-04-31T10:00:00Z',
    '0000-01-01T00:00:00Z',
    '2026-04-27T10:00:00+16:00',
    '2026-04-27 (x)',
  ])('%s, which timestamptz refuses, is a 400', async (date) => {
    const stored = await db.execute(sql`SELECT pg_input_is_valid(${date}, 'timestamptz') AS ok`);
    expect(resultRows(stored)).toEqual([{ ok: false }]);
    expect((await putVisit(date)).status).toBe(400);
  });

  test.each([
    '2024-02-29',
    '2026-04-27T10:00',
    '2026-04-27T24:00:00Z',
    '2026-04-27T10:00:00.123Z',
    '2026-04-27T10:00:00+15:59',
    '0001-01-01T00:00:00Z',
  ])('%s is stored', async (date) => {
    expect((await putVisit(date)).status).toBe(204);
  });

  test('the text a stored date is read back as is accepted again', async () => {
    await putVisit('2026-04-27T10:00:00.123Z');
    const [row] = await db.select({ date: schema.visits.date }).from(schema.visits);
    expect((await putVisit(row.date)).status).toBe(204);
  });
});
