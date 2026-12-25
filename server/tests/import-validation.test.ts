// Integration tests for POST /api/:username/import — rows and bodies rejected with 400 before any write.
import { describe, test, expect, beforeEach } from 'vitest';
import {
  createTestAccount,
  insertTestVisit,
  resetRateLimiter,
  sendAs,
  storedIds,
  truncateAll,
  VISIT_BODY,
} from './helpers.js';

beforeEach(async () => {
  await truncateAll();
  resetRateLimiter();
});

describe('POST /api/:username/import', () => {
  // Per-section row validation rejects with 400 BEFORE the replace-all transaction runs,
  // so a seeded visit must survive untouched (proves no deletes/writes happened). Only the
  // invalid-visit path was covered before; these pin the favorites/savedLocations/history
  // validators and the favorite null-payload guard (validateFavoriteRow line `payload === null`).
  describe('row validation rejections (400, no writes)', () => {
    const rowCases: Array<[string, Record<string, unknown>]> = [
      // validateFavoriteRow: explicit `payload === null` guard.
      ['favorite with payload: null', { favorites: [{ id: 'f-1', payload: null }] }],
      ['favorite with payload: []', { favorites: [{ id: 'f-1', payload: [] }] }],
      ['favorite with payload: string', { favorites: [{ id: 'f-1', payload: 'x' }] }],
      // validateFavoriteRow: missing/empty id.
      ['favorite missing id', { favorites: [{ payload: { name: 'Park' } }] }],
      // validateFavoriteRow / validateTripRow: id charset + length.
      ['favorite id with slash', { favorites: [{ id: 'a/b', payload: { name: 'Park' } }] }],
      ['visit id over 128 chars', { visits: [{ ...VISIT_BODY, id: 'a'.repeat(129) }] }],
      ['savedLocation traversal id', { savedLocations: [{ id: '..', label: 'Home', value: '60,25' }] }],
      // validateSavedLocationRow: missing required `value`.
      ['savedLocation missing value', { savedLocations: [{ id: 'sl-1', label: 'Home' }] }],
      // importTripRow: missing required route-row fields.
      ['history row missing required fields', { history: [{ id: 'bad', date: VISIT_BODY.date }] }],
    ];
    for (const [label, sectionBody] of rowCases) {
      test(`${label} → 400, seeded visit survives`, async () => {
        const account = await createTestAccount();
        await insertTestVisit(account.username, 'survivor');

        const res = await sendAs(account, 'POST', '/import', sectionBody);
        expect(res.status).toBe(400);

        // Transaction never started — the pre-existing visit is untouched.
        expect((await storedIds(account.username)).visits).toEqual(['survivor']);
      });
    }
  });

  // A top-level array has no section keys. Without the isObject guard,
  // `body.visits ?? []` (and the three siblings) become empty arrays and the
  // replace transaction wipes the account. null throws in Object.keys; a JSON
  // string's indices come back as unknown sections.
  describe('non-object JSON body → 400, seeded visit survives', () => {
    const cases: Array<[string, string]> = [
      ['array', '[]'],
      ['null', 'null'],
      ['string', JSON.stringify('not-an-object')],
    ];
    for (const [label, body] of cases) {
      test(`${label} → 400 Body must be an object`, async () => {
        const account = await createTestAccount();
        await insertTestVisit(account.username, 'survivor');

        const res = await sendAs(account, 'POST', '/import', undefined, { rawBody: body });
        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({ error: 'Body must be an object' });

        expect((await storedIds(account.username)).visits).toEqual(['survivor']);
      });
    }
  });

  // Each section value must be an array. A `null`/`undefined` value defaults to [] via `?? []`,
  // so these guards only fire for non-null, non-array values ({}, string, number, boolean).
  describe('non-array section values → 400', () => {
    const nonArrayCases: Array<[string, unknown]> = [
      ['visits', {}],
      ['favorites', 'string'],
      ['savedLocations', 5],
      ['history', true],
    ];
    for (const [key, value] of nonArrayCases) {
      test(`${key} as ${typeof value === 'object' ? 'object' : typeof value} → 400, seeded visit survives`, async () => {
        const account = await createTestAccount();
        await insertTestVisit(account.username, 'survivor');
        const res = await sendAs(account, 'POST', '/import', { [key]: value });
        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({ error: 'Each section must be an array' });

        expect((await storedIds(account.username)).visits).toEqual(['survivor']);
      });
    }
  });

  // The handler's own try/catch around c.req.json() (independent of sections.ts) returns 400
  // on an unparseable body. Auth passes first, so a valid token is required to reach the catch.
  test('non-JSON body → 400', async () => {
    const account = await createTestAccount();
    const res = await sendAs(account, 'POST', '/import', undefined, { rawBody: 'not-json' });
    expect(res.status).toBe(400);
  });
});
