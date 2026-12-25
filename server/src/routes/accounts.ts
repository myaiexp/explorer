// Account routes — POST /accounts issues a username + bearer token, DELETE /:username removes the account.
import { Hono } from 'hono';
import { eq } from 'drizzle-orm';
import type { Db } from '../db.js';
import { schema } from '../db.js';
import { createAccount } from '../username.js';
import { clientIpForStorage } from '../lib/client-ip.js';
import { SERVICE_FULL_ERROR, type ServiceStorage } from '../lib/service-storage.js';
import { accountCreationRateLimit, readRateLimit } from '../middleware/rate-limit.js';
import { accountAuth } from '../middleware/auth.js';

export function accountsRoutes(db: Db, storage: ServiceStorage): Hono {
  const app = new Hono();

  // POST /accounts — create a new account. Returns the secret token (the only
  // time it is ever sent back); the client must persist it to retain access.
  app.post('/accounts', accountCreationRateLimit(), async (c) => {
    if (await storage.isFull()) return c.json({ error: SERVICE_FULL_ERROR }, 507);
    // Records an address only from a trusted proxy's forwarding header (nginx on
    // the proxy socket); any other connection stores null — see lib/client-ip.ts.
    const ip = clientIpForStorage(c);
    try {
      const { username, token } = await createAccount(db, ip);
      return c.json({ username, token }, 201);
    } catch (err) {
      if (err instanceof RangeError) {
        return c.json({ error: 'Could not generate unique username' }, 503);
      }
      throw err;
    }
  });

  // DELETE /:username — cascade deletes all child rows via FK.
  // IP read limit runs first (same 60/min bucket as GET /:username) so
  // unauthenticated probing is throttled before the Postgres lookup.
  // accountAuth already 401s any missing account (identical to a wrong
  // token, by the anti-enumeration design), so the handler may assume :username
  // exists — same convention as sections.ts. No existence re-check here.
  app.delete('/:username', readRateLimit(), accountAuth(db), async (c) => {
    const username = c.req.param('username')!;
    await db.delete(schema.accounts).where(eq(schema.accounts.username, username));
    return new Response(null, { status: 204 });
  });

  return app;
}
