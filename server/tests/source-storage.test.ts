// The per-source storage cap: accounts created from one network share one disk budget
import { describe, expect, test } from 'vitest';
import { getTableName, sql } from 'drizzle-orm';
import {
  db,
  installServerLifecycle,
  makeVisit,
  sendAs,
  storedIds,
  TRUSTED_PROXY_ENV,
  VISIT_BODY,
  type AccountPath,
  type TestAccount,
} from './helpers.js';
import { createApp } from '../src/app.js';
import { schema } from '../src/db.js';
import { SECTIONS } from '../src/lib/cloud-sections.js';
import { resultRows } from '../src/lib/result-rows.js';
import { accountDiskBytes, sourceDiskBytes } from '../src/lib/source-storage.js';

const CAP = 20_000;
const app = createApp(db, { maxSourceBytes: CAP });

installServerLifecycle();

async function accountFrom(ip?: string): Promise<TestAccount> {
  const res = ip
    ? await app.request('/api/accounts', { method: 'POST', headers: { 'x-real-ip': ip } }, TRUSTED_PROXY_ENV)
    : await app.request('/api/accounts', { method: 'POST' });
  expect(res.status).toBe(201);
  return (await res.json()) as TestAccount;
}

const send = (account: TestAccount, method: string, path: AccountPath, body?: unknown) =>
  sendAs(account, method, path, body, { app });

// Random text, so the stored size is about the length: repeats would compress away.
function noise(chars: number): string {
  return Array.from({ length: chars }, () => Math.floor(Math.random() * 36).toString(36)).join('');
}

const favorite = (chars: number) => ({ blob: noise(chars) });

async function putStatus(account: TestAccount, id: string, chars: number): Promise<number> {
  return (await send(account, 'PUT', `/favorites/${id}`, favorite(chars))).status;
}

describe('accounts from one address', () => {
  test('share one budget: a second account cannot store what the first used up', async () => {
    const first = await accountFrom('203.0.113.5');
    const second = await accountFrom('203.0.113.5');
    expect(await putStatus(first, 'a', 15_000)).toBe(204);

    const res = await send(second, 'PUT', '/favorites/b', favorite(15_000));
    expect(res.status).toBe(409);
    expect((await res.json()).error).toMatch(/network/);
    expect(await db.select().from(schema.favorites)).toHaveLength(1);
  });

  test('do not use up the budget of another address', async () => {
    expect(await putStatus(await accountFrom('203.0.113.5'), 'a', 15_000)).toBe(204);
    expect(await putStatus(await accountFrom('203.0.113.6'), 'a', 15_000)).toBe(204);
  });

  test('get the room back when one of them deletes its data', async () => {
    const first = await accountFrom('203.0.113.5');
    const second = await accountFrom('203.0.113.5');
    await putStatus(first, 'a', 15_000);
    expect(await putStatus(second, 'b', 15_000)).toBe(409);
    expect((await send(first, 'DELETE', '')).status).toBe(204);
    expect(await putStatus(second, 'b', 15_000)).toBe(204);
  });

  test('can still shrink a row past the budget, but not grow it', async () => {
    const account = await accountFrom('203.0.113.5');
    await db.insert(schema.favorites).values({ id: 'a', username: account.username, payload: favorite(30_000) });
    expect(await putStatus(account, 'a', 31_000)).toBe(409);
    expect(await putStatus(account, 'a', 29_000)).toBe(204);
  });
});

describe('what counts as one source', () => {
  test.each([
    ['one IPv6 /48', '2001:db8:1:2::3', '2001:db8:1:ff00::9', 409],
    ['two IPv6 /48s', '2001:db8:1::1', '2001:db8:2::1', 204],
    ['two IPv4 clients in mapped form', '::ffff:203.0.113.5', '::ffff:203.0.113.6', 204],
    ['two accounts with no recorded address', undefined, undefined, 409],
  ])('%s', async (_name, ipA, ipB, expected) => {
    expect(await putStatus(await accountFrom(ipA), 'a', 15_000)).toBe(204);
    expect(await putStatus(await accountFrom(ipB), 'b', 15_000)).toBe(expected);
  });
});

// Random text in which no three characters in a row occur twice. Upper case, so that
// it cannot repeat a lower-case key stored in front of it either.
function unrepeating(chars: number): string {
  const seen = new Set<string>();
  let text = '';
  while (text.length < chars) {
    const next = text + noise(1).toUpperCase();
    const run = next.slice(-3);
    if (seen.has(run)) continue;
    seen.add(run);
    text = next;
  }
  return text;
}

// Text length says little about disk size: repeats compress away, and Postgres stores
// a jsonb number in 12 bytes that JSON writes in 2. The compressor gives up when the
// first 1,024 bytes hold no repeat, so the text in front must not have one: plain
// noise() has one often enough to compress the numbers away in about a fifth of runs.
const repeats = (chars: number) => ({ blob: 'a'.repeat(chars) });
const bulkyNumbers = (count: number) => ({ a: unrepeating(2_000), bb: Array(count).fill(1) });

describe('growth on disk that the text length does not show', () => {
  test('replacing compressible text with random text of the same length is growth', async () => {
    const account = await accountFrom('203.0.113.5');
    expect((await send(account, 'PUT', '/favorites/a', repeats(40_000))).status).toBe(204);
    expect((await send(account, 'PUT', '/favorites/a', favorite(40_000))).status).toBe(409);
    const [row] = await db.select().from(schema.favorites);
    expect(row.payload).toEqual(repeats(40_000));
  });

  test('a payload that is larger as jsonb than as text is charged its stored size', async () => {
    const account = await accountFrom('203.0.113.5');
    const res = await send(account, 'PUT', '/favorites/a', bulkyNumbers(4_000));
    expect(res.status).toBe(409);
    expect(await db.select().from(schema.favorites)).toEqual([]);
  });

  test('an import cannot ratchet past the budget through jsonb that outgrows its text', async () => {
    const account = await accountFrom('203.0.113.5');
    await db.insert(schema.favorites).values({ id: 'a', username: account.username, payload: bulkyNumbers(4_000) });
    const favorites = ['a', 'b', 'c'].map((id) => ({ id, payload: bulkyNumbers(4_000) }));
    expect((await send(account, 'POST', '/import', { favorites })).status).toBe(409);
    expect(await db.select().from(schema.favorites)).toHaveLength(1);
  });

  test('an import of the same compressible data lands even past the budget', async () => {
    const account = await accountFrom('203.0.113.5');
    const other = await accountFrom('203.0.113.5');
    await db.insert(schema.favorites).values([
      { id: 'a', username: account.username, payload: repeats(40_000) },
      { id: 'a', username: other.username, payload: favorite(30_000) },
    ]);
    const res = await send(account, 'POST', '/import', { favorites: [{ id: 'a', payload: repeats(40_000) }] });
    expect(res.status).toBe(204);
  });
});

describe('import', () => {
  test('is refused when the other accounts leave no room, and keeps what was stored', async () => {
    const first = await accountFrom('203.0.113.5');
    const second = await accountFrom('203.0.113.5');
    await putStatus(first, 'a', 15_000);
    await send(second, 'PUT', '/visits/old', VISIT_BODY);

    const res = await send(second, 'POST', '/import', { favorites: [{ id: 'b', payload: favorite(15_000) }] });
    expect(res.status).toBe(409);
    expect((await storedIds(second.username)).visits).toEqual(['old']);
  });

  test('replaces the account, so its own old rows are not added on top', async () => {
    const account = await accountFrom('203.0.113.5');
    await putStatus(account, 'a', 15_000);
    const res = await send(account, 'POST', '/import', { favorites: [{ id: 'b', payload: favorite(16_000) }] });
    expect(res.status).toBe(204);
  });

  test('that shrinks the account lands even past the budget', async () => {
    const account = await accountFrom('203.0.113.5');
    await db.insert(schema.favorites).values({ id: 'a', username: account.username, payload: favorite(40_000) });
    const res = await send(account, 'POST', '/import', { favorites: [{ id: 'a', payload: favorite(30_000) }] });
    expect(res.status).toBe(204);
  });

  test('of many nearly empty rows is charged for the space rows take', async () => {
    const account = await accountFrom('203.0.113.5');
    const visits = Array.from({ length: 200 }, (_, i) => makeVisit(`v${i}`));
    expect((await send(account, 'POST', '/import', { visits })).status).toBe(409);
  });
});

// The charge has to cover rows, their primary-key entries and TOAST, or small rows
// fill the disk while the budget still reads as nearly empty.
describe('the charge covers what Postgres writes', () => {
  const trip = { ...VISIT_BODY, routeDuration: 1, returnRouteDuration: 1 };
  test.each([
    ['visits with short ids', schema.visits, 2_000, (i: number) => ({ id: `${i}`, ...trip })],
    ['history with 128-character ids', schema.history, 2_000, (i: number) => ({ id: `${i}`.padEnd(128, 'x'), ...trip })],
    ['tiny saved locations', schema.savedLocations, 2_000, (i: number) => ({ id: `${i}`, label: 'a', value: 'b' })],
  ])('%s', async (_name, table, count, row) => {
    const { username } = await accountFrom('203.0.113.5');
    await db.execute(sql`TRUNCATE ${table}`);
    const rows = Array.from({ length: count }, (_, i) => ({ username, ...row(i) }));
    for (let i = 0; i < count; i += 1_000) {
      await db.insert(table).values(rows.slice(i, i + 1_000) as never);
    }
    const result = await db.execute(sql`SELECT pg_total_relation_size(${getTableName(table)}::regclass) AS bytes`);
    const onDisk = Number(resultRows<{ bytes: unknown }>(result)[0].bytes);
    const total = await sourceDiskBytes(db, username);
    expect(await accountDiskBytes(db, username)).toBe(total);
    expect(total).toBeGreaterThanOrEqual(onDisk);
    expect(total).toBeLessThan(2.5 * onDisk);
  });

  test('every section is counted', async () => {
    const { username } = await accountFrom('203.0.113.5');
    let before = 0;
    for (const { table } of Object.values(SECTIONS)) {
      const row = { id: 'x', username, ...VISIT_BODY, payload: {}, label: 'a', value: 'b' };
      await db.insert(table).values(row as never);
      const total = await sourceDiskBytes(db, username);
      expect(total).toBeGreaterThan(before);
      before = total;
    }
  });
});

// The write it guards is refused or rolled back only by a throw: NaN is never over a cap.
test.each([
  ['no row', []],
  ['a total that is not a number', [{ bytes: 'unknown' }]],
])('a sum that comes back as %s is an error, not an empty account', async (_name, rows) => {
  await expect(accountDiskBytes({ execute: async () => ({ rows }) }, 'alice')).rejects.toThrow(/storage used/);
});
