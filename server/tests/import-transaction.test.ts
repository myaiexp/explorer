// Integration tests for the replace transaction behind POST /api/:username/import —
// rollback when Postgres refuses a write, simultaneous imports, and a full account at the row cap.
import { describe, test, expect, beforeEach, vi } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { app, db, truncateAll, createTestAccount, authHeaders, makeVisit, resetRateLimiter, seedAllSections } from './helpers.js';
import { schema } from '../src/db.js';
import { MAX_ROWS_PER_SECTION } from '../src/lib/limits.js';

beforeEach(async () => {
  await truncateAll();
  resetRateLimiter();
});

async function postImport(username: string, token: string, body: unknown): Promise<Response> {
  return app.request(`/api/${username}/import`, {
    method: 'POST',
    body: JSON.stringify(body),
    headers: { 'content-type': 'application/json', ...authHeaders(token) },
  });
}

async function storedIds(username: string) {
  const idsIn = async (table: typeof schema.visits | typeof schema.favorites | typeof schema.savedLocations | typeof schema.history) =>
    (await db.select({ id: table.id }).from(table).where(eq(table.username, username))).map((r) => r.id);
  return {
    visits: await idsIn(schema.visits),
    favorites: await idsIn(schema.favorites),
    savedLocations: await idsIn(schema.savedLocations),
    history: await idsIn(schema.history),
  };
}

describe('POST /api/:username/import — replace transaction', () => {
  // The constraint stands in for any database error. A value Postgres refuses but
  // validation accepts would stop working as soon as validation learned to refuse it.
  // History is inserted last, so the four deletes and three inserts precede the failure.
  test('a database error part-way through restores all four sections', async () => {
    const { username: u, token } = await createTestAccount();
    await seedAllSections(u);
    const before = await storedIds(u);

    await db.execute(sql`ALTER TABLE history DROP CONSTRAINT IF EXISTS test_refuse_row`);
    await db.execute(sql`ALTER TABLE history ADD CONSTRAINT test_refuse_row CHECK (id <> 'refused-by-db')`);
    // Hono logs the error it turns into the 500.
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const res = await postImport(u, token, {
        visits: [makeVisit('new-visit')],
        favorites: [{ id: 'new-fav', payload: { name: 'Lake' } }],
        savedLocations: [{ id: 'new-sl', label: 'Home', value: '60,25' }],
        history: [makeVisit('refused-by-db')],
      });
      expect(res.status).toBe(500);
    } finally {
      logged.mockRestore();
      await db.execute(sql`ALTER TABLE history DROP CONSTRAINT IF EXISTS test_refuse_row`);
    }

    expect(before).toEqual({
      visits: ['seed-visit'], favorites: ['seed-fav'], savedLocations: ['seed-sl'], history: ['seed-hist'],
    });
    expect(await storedIds(u)).toEqual(before);
  });

  // Without the account lock each DELETE misses the rows the others have not yet
  // committed, and the account keeps all of them, past every per-account cap.
  test('simultaneous imports replace each other instead of adding up', async () => {
    const { username: u, token } = await createTestAccount();
    const responses = await Promise.all(
      Array.from({ length: 6 }, (_, i) => postImport(u, token, { visits: [makeVisit(`from-${i}`)] })),
    );
    expect(responses.map((r) => r.status)).toEqual(Array(6).fill(204));
    expect((await storedIds(u)).visits).toHaveLength(1);
  });

  // One INSERT for a full section would need more bind parameters than Postgres's
  // 65,535 per statement, and drizzle overflows the stack building it. The body stays under the import byte cap.
  test('stores every row when all four sections are at the row cap', async () => {
    const { username: u, token } = await createTestAccount();
    const fill = <T>(row: (id: string) => T) =>
      Array.from({ length: MAX_ROWS_PER_SECTION }, (_, i) => row(`r-${i}`));

    const res = await postImport(u, token, {
      visits: fill(makeVisit),
      favorites: fill((id) => ({ id, payload: {} })),
      savedLocations: fill((id) => ({ id, label: 'Home', value: '60,25' })),
      history: fill(makeVisit),
    });
    expect(res.status).toBe(204);

    const stored = await storedIds(u);
    for (const ids of Object.values(stored)) {
      expect(new Set(ids).size).toBe(MAX_ROWS_PER_SECTION);
    }
  }, 30_000);
});
