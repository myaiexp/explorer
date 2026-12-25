// Integration tests for owner scoping of the section PUT/DELETE routes.
import { describe, test, expect, beforeEach } from 'vitest';
import { eq, and } from 'drizzle-orm';
import {
  createTestAccount,
  db,
  insertTrip,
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

// The section id is unique only WITHIN an account (composite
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
