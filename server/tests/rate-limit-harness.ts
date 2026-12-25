// The rate-limit suites' shared request pieces. Imports no database, unlike helpers.ts,
// which opens the test pool when it is loaded.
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
