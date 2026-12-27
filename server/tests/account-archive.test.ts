// GET /:username/archive/:section — cursor-paged full-geometry archive dump
import { describe, test, expect } from 'vitest';
import { sql } from 'drizzle-orm';
import {
  createTestAccount,
  dayStamp,
  db,
  insertTrip,
  installServerLifecycle,
  sendAs,
  type TestAccount,
} from './helpers.js';
import { schema } from '../src/db.js';
import {
  ARCHIVE_PAGE_DEFAULT_ROWS,
  ARCHIVE_PAGE_MAX_BYTES,
  ARCHIVE_PAGE_MAX_ROWS,
  GET_SNAPSHOT_MAX_BYTES,
} from '../src/lib/limits.js';

installServerLifecycle();

interface Page {
  section: string;
  rows: Array<Record<string, unknown>>;
  nextCursor: string | null;
}

// A routeCoords array of at least `bytes` serialized JSON. Measured rather than
// estimated from a per-pair guess: jsonb rounds trailing zeros off the numbers,
// so a fixed multiplier drifts. Postgres' jsonb::text — what the byte bound
// actually counts — adds ", " between elements, so the stored size only ever
// comes out above this, which is the safe direction for every threshold here.
function coordsOfBytes(bytes: number): [number, number][] {
  const out: [number, number][] = [];
  let size = 2;
  for (let i = 0; size < bytes; i++) {
    const pair: [number, number] = [60 + i * 1e-6, 25 + i * 1e-6];
    out.push(pair);
    size += JSON.stringify(pair).length + 1;
  }
  return out;
}

// The multi-megabyte fixtures below push ~10 MB through pg; the 5 s default
// times the test out mid-insert, and the NEXT test's reset then lands
// while those inserts are still in flight (FK violations on a wiped account).
const FAT_TIMEOUT = 60_000;

async function fetchPage(
  account: TestAccount,
  section: string,
  query = '',
): Promise<{ status: number; body: Page }> {
  const res = await sendAs(account, 'GET', `/archive/${section}${query}`);
  return { status: res.status, body: (await res.json()) as Page };
}

// Every id of a section in the order the pages return them, following nextCursor
// until it is null. Throws on a walk that does not end within maxPages.
async function walkIds(account: TestAccount, section: string, limit?: number, maxPages = 20): Promise<string[]> {
  const ids: string[] = [];
  let cursor: string | null = null;
  for (let i = 0; i < maxPages; i++) {
    const query = new URLSearchParams();
    if (limit !== undefined) query.set('limit', String(limit));
    if (cursor) query.set('cursor', cursor);
    const page = await fetchPage(account, section, `?${query}`);
    expect(page.status).toBe(200);
    ids.push(...page.body.rows.map((r) => r.id as string));
    cursor = page.body.nextCursor;
    if (!cursor) return ids;
  }
  throw new Error(`${section} walk did not end within ${maxPages} pages`);
}

describe('GET /api/:username/archive/:section', () => {
  test('walks every visit newest-first across pages, geometry intact', async () => {
    const account = await createTestAccount();
    for (let i = 0; i < 5; i++) {
      await insertTrip(schema.visits, account.username, `v-${i}`, { date: dayStamp(i), routeCoords: [[60 + i, 25 + i]] });
    }

    const first = await fetchPage(account, 'visits', '?limit=2');
    expect(first.status).toBe(200);
    expect(first.body.section).toBe('visits');
    expect(first.body.rows.map((r) => r.id)).toEqual(['v-4', 'v-3']);
    // The point of the endpoint: stored geometry, not the keep-window strip.
    expect(first.body.rows[0]!.routeCoords).toEqual([[64, 29]]);
    expect(first.body.nextCursor).toBeTruthy();

    const second = await fetchPage(
      account, 'visits', `?limit=2&cursor=${encodeURIComponent(first.body.nextCursor!)}`,
    );
    expect(second.body.rows.map((r) => r.id)).toEqual(['v-2', 'v-1']);
    expect(second.body.nextCursor).toBeTruthy();

    const third = await fetchPage(
      account, 'visits', `?limit=2&cursor=${encodeURIComponent(second.body.nextCursor!)}`,
    );
    expect(third.body.rows.map((r) => r.id)).toEqual(['v-0']);
    // Last page — the walk terminates rather than handing back an empty page.
    expect(third.body.nextCursor).toBeNull();
  });

  test('walks every history row newest-first across pages, geometry intact', async () => {
    const account = await createTestAccount();
    for (let i = 0; i < 3; i++) {
      await insertTrip(schema.history, account.username, `h-${i}`, { date: dayStamp(i), routeCoords: [[60 + i, 25 + i]] });
    }
    const first = await fetchPage(account, 'history', '?limit=2');
    expect(first.status).toBe(200);
    expect(first.body.rows.map((r) => r.id)).toEqual(['h-2', 'h-1']);
    expect(first.body.rows[0]!.routeCoords).toEqual([[62, 27]]);
    const second = await fetchPage(account, 'history', `?limit=2&cursor=${encodeURIComponent(first.body.nextCursor!)}`);
    expect(second.body.rows.map((r) => r.id)).toEqual(['h-0']);
    expect(second.body.rows[0]!.routeCoords).toEqual([[60, 25]]);
    expect(second.body.nextCursor).toBeNull();
  });

  test('an empty section is one empty page with no cursor', async () => {
    const account = await createTestAccount();
    const page = await fetchPage(account, 'history');
    expect(page.status).toBe(200);
    expect(page.body.rows).toEqual([]);
    expect(page.body.nextCursor).toBeNull();
  });

  test('recovers an archive too big for ?geometry=full, which still 413s', async () => {
    const account = await createTestAccount();
    // Six ~1.5 MB visits — 9 MB, over GET_SNAPSHOT_MAX_BYTES (8 MiB) in total.
    const fat = coordsOfBytes(1_500_000);
    for (let i = 0; i < 6; i++) await insertTrip(schema.visits, account.username, `fat-${i}`, { date: dayStamp(i), routeCoords: fat });

    const dump = await sendAs(account, 'GET', '?geometry=full');
    expect(dump.status).toBe(413);

    // The escape hatch: same rows, one bounded page at a time.
    const seen = await walkIds(account, 'visits');
    expect(seen).toEqual(['fat-5', 'fat-4', 'fat-3', 'fat-2', 'fat-1', 'fat-0']);
  }, FAT_TIMEOUT);

  test('cuts a page at ARCHIVE_PAGE_MAX_BYTES rather than the row limit', async () => {
    const account = await createTestAccount();
    // Each row is a third of the page budget as compact JSON and more as stored:
    // jsonb::text adds spaces. So two fit and a third goes over.
    const chunk = coordsOfBytes(Math.floor(ARCHIVE_PAGE_MAX_BYTES / 3));
    for (let i = 0; i < 5; i++) await insertTrip(schema.visits, account.username, `b-${i}`, { date: dayStamp(i), routeCoords: chunk });

    const page = await fetchPage(account, 'visits');
    expect(page.body.rows.map((r) => r.id)).toEqual(['b-4', 'b-3']);
    expect(page.body.nextCursor).toBeTruthy();
  }, FAT_TIMEOUT);

  test('a single row over the page budget is still returned, alone', async () => {
    const account = await createTestAccount();
    // Reachable through bulk import, whose body cap (5 MiB) is above the page
    // budget — so the page must never stall on a row it cannot fit.
    await insertTrip(schema.visits, account.username, 'huge', { date: dayStamp(1), routeCoords: coordsOfBytes(ARCHIVE_PAGE_MAX_BYTES + 500_000) });
    await insertTrip(schema.visits, account.username, 'small', { date: dayStamp(0), routeCoords: [[60, 25]] });

    const page = await fetchPage(account, 'visits');
    expect(page.body.rows.map((r) => r.id)).toEqual(['huge']);
    expect(page.body.nextCursor).toBeTruthy();

    const next = await fetchPage(
      account, 'visits', `?cursor=${encodeURIComponent(page.body.nextCursor!)}`,
    );
    expect(next.body.rows.map((r) => r.id)).toEqual(['small']);
    expect(next.body.nextCursor).toBeNull();
  }, FAT_TIMEOUT);

  test('paginates favorites and savedLocations on updatedAt', async () => {
    const account = await createTestAccount();
    for (let i = 0; i < 3; i++) {
      await db.insert(schema.favorites).values({
        id: `f-${i}`, username: account.username, payload: { name: `p${i}` }, updatedAt: new Date(dayStamp(i)),
      });
      await db.insert(schema.savedLocations).values({
        id: `s-${i}`, username: account.username, label: `l${i}`, value: `v${i}`, updatedAt: new Date(dayStamp(i)),
      });
    }

    const favs = await fetchPage(account, 'favorites', '?limit=2');
    expect(favs.body.rows.map((r) => r.id)).toEqual(['f-2', 'f-1']);
    expect(favs.body.rows[0]!.payload).toEqual({ name: 'p2' });

    const locs = await fetchPage(account, 'savedLocations', '?limit=2');
    expect(locs.body.rows.map((r) => r.id)).toEqual(['s-2', 's-1']);
    expect(locs.body.nextCursor).toBeTruthy();
  });

  test('ties on the sort column are broken by id, so no row repeats or vanishes', async () => {
    const account = await createTestAccount();
    const same = dayStamp(3);
    for (const id of ['t-a', 't-b', 't-c', 't-d']) await insertTrip(schema.visits, account.username, id, { date: same });

    expect(await walkIds(account, 'visits', 2)).toEqual(['t-d', 't-c', 't-b', 't-a']);
  });

  // updated_at is filled by now(), so every row of one import shares a stamp with
  // microseconds. A cursor cut to milliseconds sorts below the rest of the batch
  // and skips it.
  test('favorites and savedLocations sharing a microsecond updatedAt are all returned once', async () => {
    const account = await createTestAccount();
    const updatedAt = sql`'2026-01-01T00:00:00.123456Z'::timestamptz`;
    for (const n of ['a', 'b', 'c', 'd']) {
      await db.insert(schema.favorites).values({
        id: `f-${n}`, username: account.username, payload: { name: n }, updatedAt,
      });
      await db.insert(schema.savedLocations).values({
        id: `s-${n}`, username: account.username, label: n, value: n, updatedAt,
      });
    }

    expect(await walkIds(account, 'favorites', 2)).toEqual(['f-d', 'f-c', 'f-b', 'f-a']);
    expect(await walkIds(account, 'savedLocations', 2)).toEqual(['s-d', 's-c', 's-b', 's-a']);
  });

  test('never leaks another account\'s rows', async () => {
    const mine = await createTestAccount();
    const theirs = await createTestAccount();
    await insertTrip(schema.visits, mine.username, 'shared-id', { date: dayStamp(1) });
    await insertTrip(schema.visits, theirs.username, 'shared-id', { date: dayStamp(2) });

    const page = await fetchPage(mine, 'visits');
    expect(page.body.rows).toHaveLength(1);
    expect(page.body.rows[0]!.username).toBe(mine.username);
  });

  describe('input validation', () => {
    test('rejects an unknown section', async () => {
      const account = await createTestAccount();
      const res = await sendAs(account, 'GET', '/archive/accounts');
      expect(res.status).toBe(400);
    });

    test.each([
      ['?limit=0', 'zero'],
      ['?limit=-1', 'negative'],
      ['?limit=abc', 'non-numeric'],
      ['?limit=1.5', 'fractional'],
      [`?limit=${ARCHIVE_PAGE_MAX_ROWS + 1}`, 'above the max'],
    ])('rejects limit %s (%s)', async (query) => {
      const account = await createTestAccount();
      const res = await sendAs(account, 'GET', `/archive/visits${query}`);
      expect(res.status).toBe(400);
    });

    test.each([1, ARCHIVE_PAGE_MAX_ROWS])('accepts limit %i, an end of the range', async (limit) => {
      const account = await createTestAccount();
      const page = await fetchPage(account, 'visits', `?limit=${limit}`);
      expect(page).toEqual({ status: 200, body: { section: 'visits', rows: [], nextCursor: null } });
    });

    const STAMP = '2026-04-27T10:00:00.000000Z';
    const cursorOf = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');

    test.each([
      ['not-base64!!', 'malformed base64'],
      [Buffer.from('{"k":"nope"}').toString('base64url'), 'missing id'],
      [Buffer.from('not json').toString('base64url'), 'not JSON'],
      [Buffer.from('{"k":"whenever","i":"x"}').toString('base64url'), 'unparseable timestamp'],
      [Buffer.from('null').toString('base64url'), 'JSON null'],
      [cursorOf({ k: STAMP }), 'valid timestamp, missing id'],
      [cursorOf({ k: STAMP, i: '' }), 'empty id'],
      [cursorOf({ k: STAMP, i: 7 }), 'id that is not a string'],
      [cursorOf({ k: [STAMP], i: 'x' }), 'timestamp that is not a string'],
    ])('rejects cursor %s (%s)', async (cursor) => {
      const account = await createTestAccount();
      const res = await sendAs(account, 'GET', `/archive/visits?cursor=${encodeURIComponent(cursor)}`);
      expect(res.status).toBe(400);
    });
  });

  describe('auth', () => {
    test('401s with no token', async () => {
      const account = await createTestAccount();
      const res = await sendAs({ username: account.username }, 'GET', '/archive/visits');
      expect(res.status).toBe(401);
    });

    test('401s with another account\'s token', async () => {
      const mine = await createTestAccount();
      const theirs = await createTestAccount();
      const res = await sendAs({ username: mine.username, token: theirs.token }, 'GET', '/archive/visits');
      expect(res.status).toBe(401);
    });
  });

  test('page budget stays under the whole-snapshot cap it exists to page around', () => {
    expect(ARCHIVE_PAGE_MAX_BYTES).toBeLessThan(GET_SNAPSHOT_MAX_BYTES);
    expect(ARCHIVE_PAGE_DEFAULT_ROWS).toBeLessThanOrEqual(ARCHIVE_PAGE_MAX_ROWS);
  });
});
