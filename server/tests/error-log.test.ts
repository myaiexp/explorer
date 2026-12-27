// @vitest-environment node
// What a failed request leaves in the service log. The log outlives DELETE /:username
// and is readable without a database credential, so it must not hold a walker's data.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { inspect } from 'node:util';
import { sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { onRequestError } from '../src/lib/request-error.js';
import { createTestAccount, db, makeVisit, resetServerState, sendAs } from './helpers.js';

const LABEL = 'Salaisentie 7, Jyväskylä';
const PRIVATE = { startLat: 62.24147, startLng: 25.72088, startLabel: LABEL };
const SECRETS = ['62.24147', '25.72088', 'Salaisentie', 'Jyväskylä'];

let logged: ReturnType<typeof vi.spyOn>;

// Rendered the way console.error renders its arguments, nested causes included.
const logText = () =>
  logged.mock.calls.flat().map((a: unknown) => (typeof a === 'string' ? a : inspect(a, { depth: 9 }))).join('\n');

beforeEach(() => {
  logged = vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => logged.mockRestore());

describe('a query Postgres refuses', () => {
  // A constraint only this file's label breaks. Postgres puts the whole failing row
  // in the error's detail, so the cause carries the data as well as the message.
  const drop = sql`ALTER TABLE visits DROP CONSTRAINT IF EXISTS error_log_test`;
  beforeAll(async () => {
    await db.execute(drop);
    await db.execute(sql.raw(
      `ALTER TABLE visits ADD CONSTRAINT error_log_test CHECK (start_label <> '${LABEL}') NOT VALID`,
    ));
  });
  afterAll(() => db.execute(drop));
  beforeEach(async () => {
    await resetServerState();
  });

  test.each([
    ['section PUT', 'PUT', '/visits/v1', { ...makeVisit('v1'), ...PRIVATE }],
    ['import', 'POST', '/import', {
      visits: [{ ...makeVisit('v1'), ...PRIVATE }], favorites: [], savedLocations: [], history: [],
    }],
  ] as const)('%s: answers 500 and logs the SQLSTATE without the row', async (_name, method, path, body) => {
    const account = await createTestAccount();
    const res = await sendAs(account, method, path, body);
    expect(res.status).toBe(500);
    expect(await res.text()).toBe('Internal Server Error');

    const text = logText();
    expect(text).toContain(method);
    expect(text).toContain('DrizzleQueryError');
    expect(text).toContain('23514');
    for (const secret of [...SECRETS, account.username]) expect(text).not.toContain(secret);
  });
});

describe('onRequestError', () => {
  const failWith = (err: Error) => {
    const app = new Hono();
    app.onError(onRequestError);
    app.get('/', () => { throw err; });
    return app.request('/');
  };

  test('logs where an error was thrown but not its message', async () => {
    await failWith(new TypeError(`cannot read ${LABEL}\n    at ${LABEL}`));
    expect(logText()).toContain('TypeError');
    expect(logText()).toContain('error-log.test.ts');
    expect(logText()).not.toContain('Salaisentie');
  });

  test.each(['rewritten', ''])('logs no stack when the message was changed to "%s" after construction', async (message) => {
    const err = new Error(LABEL);
    // V8 writes the message into the stack when the stack is first read.
    expect(err.stack).toContain('Salaisentie');
    err.message = message;
    await failWith(err);
    // The whole line: a cut at the wrong place leaves most of the address.
    expect(logText()).toBe('Request failed: GET Error');
  });

  test('ignores a code that is not an error code', async () => {
    await failWith(Object.assign(new Error('x'), { code: LABEL }));
    expect(logText()).not.toContain('Salaisentie');
  });

  test('an HTTPException keeps its own response and is not logged', async () => {
    const res = await failWith(new HTTPException(413, { message: 'Too big' }));
    expect(res.status).toBe(413);
    expect(await res.text()).toBe('Too big');
    expect(logged).not.toHaveBeenCalled();
  });
});
