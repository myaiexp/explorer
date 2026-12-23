// Integration tests for text Postgres cannot store — U+0000 anywhere, and lone surrogates in jsonb.
import { describe, test, expect, beforeEach } from 'vitest';
import { sql } from 'drizzle-orm';
import { app, db, truncateAll, createTestAccount, authHeaders, VISIT_BODY, resetRateLimiter } from './helpers.js';
import { schema } from '../src/db.js';
import { encodeCursor } from '../src/lib/archive-page.js';
import { resultRows } from '../src/lib/result-rows.js';

beforeEach(async () => {
  await truncateAll();
  resetRateLimiter();
});

const NUL = 'a\0b';
const LONE_HIGH = 'a\ud800b';
const LONE_LOW = 'a\udc00b';

async function send(method: string, path: string, body?: unknown) {
  const { username, token } = await createTestAccount();
  return app.request(`/api/${username}/${path}`, {
    method,
    body: body === undefined ? undefined : JSON.stringify(body),
    headers: { 'content-type': 'application/json', ...authHeaders(token) },
  });
}

// Section route, its import key, and a row holding the bad text.
const UNSTORABLE: Array<[string, string, string, Record<string, unknown>]> = [
  ['history destName', 'history', 'history', { ...VISIT_BODY, destName: NUL }],
  ['history startLabel', 'history', 'history', { ...VISIT_BODY, startLabel: NUL }],
  ['history tripMode', 'history', 'history', { ...VISIT_BODY, tripMode: NUL }],
  ['visit poiCategory', 'visits', 'visits', { ...VISIT_BODY, poiCategory: NUL }],
  ['saved-location label', 'saved-locations', 'savedLocations', { label: NUL, value: 'x' }],
  ['saved-location value', 'saved-locations', 'savedLocations', { label: 'x', value: NUL }],
  ['favorite value', 'favorites', 'favorites', { destName: NUL }],
  ['favorite key', 'favorites', 'favorites', { [NUL]: 1 }],
  ['favorite nested value', 'favorites', 'favorites', { tags: [{ name: NUL }] }],
  ['favorite lone high surrogate', 'favorites', 'favorites', { destName: LONE_HIGH }],
  ['favorite lone low surrogate', 'favorites', 'favorites', { destName: LONE_LOW }],
  ['favorite lone surrogate in a key', 'favorites', 'favorites', { [LONE_HIGH]: 1 }],
];

// A 500 here is worse than a 400: the client's sync queue retries a 5xx forever,
// so one unstorable row would hold back every later change.
describe('text Postgres refuses is a 400', () => {
  test.each(UNSTORABLE)('PUT %s', async (_label, route, _key, body) => {
    expect((await send('PUT', `${route}/r1`, body)).status).toBe(400);
  });

  test.each(UNSTORABLE)('import %s', async (_label, _route, key, body) => {
    expect((await send('POST', 'import', { [key]: [{ id: 'r1', ...body }] })).status).toBe(400);
  });

  test('DELETE of an id with a NUL', async () => {
    expect((await send('DELETE', 'saved-locations/a%00b')).status).toBe(400);
  });

  test('an archive cursor with a NUL', async () => {
    const cursor = encodeCursor('2026-04-27T10:00:00.000000Z', NUL);
    expect((await send('GET', `archive/visits?cursor=${cursor}`)).status).toBe(400);
  });

  test('a username with a NUL is an ordinary 401', async () => {
    const res = await app.request('/api/a%00b', { headers: authHeaders('t') });
    expect(res.status).toBe(401);
  });
});

describe('the rule matches Postgres', () => {
  test.each([
    ['NUL', NUL, false],
    ['lone high surrogate', LONE_HIGH, false],
    ['lone low surrogate', LONE_LOW, false],
    ['emoji (a surrogate pair)', 'a😀b', true],
    ['other control characters', 'a\u0001\n\u007fb', true],
    ['a literal backslash-u0000', 'a\\u0000b', true],
  ])('%s in jsonb', async (_label, text, ok) => {
    const json = JSON.stringify({ destName: text });
    const valid = await db.execute(sql`SELECT pg_input_is_valid(${json}, 'jsonb') AS ok`);
    expect(resultRows(valid)).toEqual([{ ok }]);
    expect((await send('PUT', 'favorites/f1', { destName: text })).status).toBe(ok ? 204 : 400);
  });

  // The driver encodes it as U+FFFD, which a text column takes.
  test('a lone surrogate in a text column is stored', async () => {
    expect((await send('PUT', 'history/h1', { ...VISIT_BODY, destName: LONE_HIGH })).status).toBe(204);
    const [row] = await db.select({ destName: schema.history.destName }).from(schema.history);
    expect(row.destName).toBe('a\ufffdb');
  });
});
