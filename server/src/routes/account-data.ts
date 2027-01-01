// GET /:username — four-section account snapshot (cloud-backup read)
import { Hono } from 'hono';
import type { Db } from '../db.js';
import { accountAuth } from '../middleware/auth.js';
import { readRateLimit } from '../middleware/rate-limit.js';
import { accountSnapshotJson } from '../lib/account-snapshot.js';
import { createGate, GateFull, type GateLimits } from '../lib/concurrency-gate.js';
import {
  GET_SNAPSHOT_CONCURRENCY,
  GET_SNAPSHOT_MAX_BYTES,
  GET_SNAPSHOT_RETRY_SECONDS,
  GET_SNAPSHOT_WAITING,
} from '../lib/limits.js';

// The limits are for tests; production uses the GET_SNAPSHOT_* ones.
export function accountDataRoutes(
  db: Db,
  limits: GateLimits = { maxConcurrent: GET_SNAPSHOT_CONCURRENCY, maxWaiting: GET_SNAPSHOT_WAITING },
): Hono {
  const app = new Hono();
  const gate = createGate(limits);

  // GET /:username — return all four sections. IP rate limit runs first
  // (throttles probing), then per-account token auth, then the gate, so only an
  // account's owner can take a place in it. The newest rows keep their polylines and
  // favorite payloads within GET_GEOMETRY_KEEP rows a section and one byte budget; the
  // rest are stripped, never refused, because the client loads this on every visit
  // (sync.js Case 2). `?geometry=full` strips nothing, and answers 413 when the
  // account stores more than that budget.
  app.get('/:username', readRateLimit(), accountAuth(db), async (c) => {
    const username = c.req.param('username')!;
    const fullGeometry = c.req.query('geometry') === 'full';

    let json: string | null;
    try {
      json = await gate(() => accountSnapshotJson(db, username, fullGeometry));
    } catch (err) {
      if (!(err instanceof GateFull)) throw err;
      return c.json({ error: 'Server is busy' }, 503, {
        'Retry-After': String(GET_SNAPSHOT_RETRY_SECONDS),
      });
    }
    if (json === null) {
      return c.json(
        { error: `Snapshot exceeds maximum size of ${GET_SNAPSHOT_MAX_BYTES} bytes` },
        413,
      );
    }
    return c.body(json, 200, { 'Content-Type': 'application/json' });
  });

  return app;
}
