// Hono app factory — assembles middleware + route modules.
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { secureHeaders } from 'hono/secure-headers';
import type { Db } from './db.js';
import { accountsRoutes } from './routes/accounts.js';
import { accountArchiveRoutes } from './routes/account-archive.js';
import { accountDataRoutes } from './routes/account-data.js';
import { importRoutes } from './routes/import.js';
import { sectionsRoutes } from './routes/sections.js';
import { onRequestError } from './lib/request-error.js';
import { createServiceStorage } from './lib/service-storage.js';

// The options are for tests; production uses MAX_SERVICE_BYTES and MAX_SOURCE_BYTES.
export function createApp(
  db: Db,
  opts: { maxServiceBytes?: number; maxSourceBytes?: number } = {},
): Hono {
  const app = new Hono();
  // Covers the mounted route modules too: they set no handler of their own.
  app.onError(onRequestError);
  // One instance for every route, so they share one cached measurement.
  const storage = createServiceStorage(db, { maxBytes: opts.maxServiceBytes });

  // Defense-in-depth security headers. Responses are JSON-only, so a
  // locked-down CSP (default-src 'none') and DENY framing are appropriate —
  // there is nothing legitimate to render, embed, or frame from this origin.
  app.use(
    '*',
    secureHeaders({
      contentSecurityPolicy: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] },
      xFrameOptions: 'DENY',
      referrerPolicy: 'no-referrer',
      // xContentTypeOptions defaults to 'nosniff'
    })
  );

  // Production allows only the deployed frontend origin. Localhost dev origins
  // are added only outside production (gated by NODE_ENV) so a local page can't
  // make credentialed cross-origin requests against the live API.
  const allowedOrigins = ['https://mase.fi'];
  if (process.env.NODE_ENV !== 'production') {
    allowedOrigins.push('http://localhost:8080', 'http://localhost:9755');
  }

  // Explicit allowHeaders so preflight never parses attacker-controlled
  // Access-Control-Request-Headers (CVE-2026-69207). The
  // client sends Authorization + Content-Type; X-Account-Token is the
  // auth fallback header.
  app.use(
    '*',
    cors({
      origin: allowedOrigins,
      allowHeaders: ['Authorization', 'Content-Type', 'X-Account-Token'],
    })
  );

  app.get('/api/health', (c) => c.json({ status: 'ok' }));

  app.route('/api', accountsRoutes(db, storage));
  app.route('/api', sectionsRoutes(db, { storage, maxSourceBytes: opts.maxSourceBytes }));
  app.route('/api', importRoutes(db, { storage, maxSourceBytes: opts.maxSourceBytes }));
  // Before accountDataRoutes: its GET /:username would not match the three-segment
  // archive path anyway, but keeping the more specific route first states the
  // intent rather than relying on Hono's matcher.
  app.route('/api', accountArchiveRoutes(db));
  app.route('/api', accountDataRoutes(db));

  return app;
}
