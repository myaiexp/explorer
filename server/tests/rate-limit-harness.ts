// The rate-limit suites' shared request pieces. Imports no database, unlike helpers.ts,
// which opens the test pool when it is loaded.
import { expect } from 'vitest';
import { Hono } from 'hono';
import { ipWriteRateLimit, usernameWriteRateLimit } from '../src/middleware/rate-limit.js';
import { PROXY_SOCKET_FLAG } from '../src/lib/client-ip.js';

// Hono `app.request` Env that simulates a request nginx delivered over
// /run/wander-api.sock — the only path on which lib/client-ip.ts trusts
// forwarding headers. Without it, client-supplied
// XFF / X-Real-IP is ignored and the rate-limit key is 'unknown'.
export const TRUSTED_PROXY_ENV = { [PROXY_SOCKET_FLAG]: true } as const;

// The real write limiters on a no-op handler, so the bucket logic is exercised with
// no DB and fake timers stay clear of the pg pool. Production mounts
// ipWriteRateLimit BEFORE accountAuth and usernameWriteRateLimit AFTER it; here
// they are stacked with no auth between them. The username comes from the path
// param, read inside the middleware, as in sections.ts.
const app = new Hono();
app.put(
  '/:username/write',
  ipWriteRateLimit(),
  usernameWriteRateLimit(),
  (c) => c.body(null, 204),
);

// Sends `count` requests one after another and checks the status of each: a budget spent
// by requests that failed for another reason would leave the caller's 429 proving nothing.
// send gets the request's index. What comes after the budget is the caller's to assert.
export async function spendBudget(
  count: number,
  send: (i: number) => Response | Promise<Response>,
  expectedStatus: number,
): Promise<void> {
  for (let i = 0; i < count; i++) {
    expect((await send(i)).status, `request ${i + 1} of ${count}`).toBe(expectedStatus);
  }
}

// How many of `count` requests answer `status` — for a budget that is only partly refilled.
export async function countStatus(
  count: number,
  send: (i: number) => Response | Promise<Response>,
  status: number,
): Promise<number> {
  let matched = 0;
  for (let i = 0; i < count; i++) {
    if ((await send(i)).status === status) matched++;
  }
  return matched;
}

// One write by `username`, arriving through nginx from `ip`.
// async, not a bare `Promise<Response>` return type: app.request is overloaded to
// `Response | Promise<Response>`, which does not assign to the narrower annotation.
export async function write(username: string, ip: string): Promise<Response> {
  return app.request(
    `/${username}/write`,
    { method: 'PUT', headers: { 'x-forwarded-for': ip } },
    TRUSTED_PROXY_ENV,
  );
}
