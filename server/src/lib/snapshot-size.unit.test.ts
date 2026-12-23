// Unit tests for stored-bytes budget helpers and snapshot-size fallbacks.
import { describe, it, expect } from 'vitest';
import { schema } from '../db.js';
import {
  GET_SNAPSHOT_MAX_BYTES,
  MAX_IMPORT_BODY_BYTES,
  MAX_STORED_BYTES,
} from './limits.js';
import {
  estimateRowStoredBytes,
  estimateStoredSnapshotBytes,
  incomingStoredBytes,
  storedJsonbBytes,
  wouldExceedStoredBudget,
} from './snapshot-size.js';

function fakeDb(result: unknown) {
  return { execute: async () => result };
}

describe('MAX_STORED_BYTES', () => {
  it('is 32 MiB — larger than the GET dump cap and the import body cap', () => {
    expect(MAX_STORED_BYTES).toBe(32 * 1024 * 1024);
    expect(MAX_STORED_BYTES).toBeGreaterThan(GET_SNAPSHOT_MAX_BYTES);
    // A single import cannot exceed the stored budget unless these drift; the
    // runtime import check exists so a later body-cap raise cannot silently
    // land a too-fat replace.
    expect(MAX_IMPORT_BODY_BYTES).toBeLessThanOrEqual(MAX_STORED_BYTES);
  });
});

describe('storedJsonbBytes', () => {
  it('counts postgres jsonb text, which spaces separators and sorts object keys', () => {
    // Compact JSON.stringify under-counts octet_length(jsonb::text): spaces
    // after ',' and ':', and keys ordered by byte length then memcmp.
    const coords = [[24.94, 61.5], [24.95, 61.6]];
    const pgCoords = '[[24.94, 61.5], [24.95, 61.6]]';
    expect(Buffer.byteLength(pgCoords)).toBeGreaterThan(Buffer.byteLength(JSON.stringify(coords)));
    expect(storedJsonbBytes(coords)).toBe(Buffer.byteLength(pgCoords));
    expect(storedJsonbBytes({ b: 1, a: 2 })).toBe(Buffer.byteLength('{"a": 2, "b": 1}'));
    expect(storedJsonbBytes('hi')).toBe(4); // '"hi"'
  });

  it('returns 0 for null, undefined, and unserializable values', () => {
    expect(storedJsonbBytes(null)).toBe(0);
    expect(storedJsonbBytes(undefined)).toBe(0);
    expect(storedJsonbBytes(() => {})).toBe(0);
  });

  it('reads each nested value once, so the cost is linear in depth', () => {
    // Counts reads instead of timing: a second read per level doubles the work at
    // every level, and a slow synchronous call cannot be cut short by a timeout.
    const depth = 16;
    let reads = 0;
    let value: object = {};
    for (let i = 0; i < depth; i++) {
      const child = value;
      value = Object.defineProperty({}, 'a', {
        enumerable: true,
        get() {
          reads++;
          return child;
        },
      });
    }
    expect(storedJsonbBytes(value)).toBe('{"a": '.length * depth + '{}'.length + depth);
    expect(reads).toBe(depth);
  });

  it('leaves out object keys whose value has no JSON form', () => {
    expect(storedJsonbBytes({ a: undefined, b: 1, c: () => {} })).toBe('{"b": 1}'.length);
  });

  it('counts UTF-8, not UTF-16 code units', () => {
    // One emoji is 2 UTF-16 units and 4 UTF-8 bytes. jsonb text adds the
    // space after ':' that compact JSON.stringify omits.
    const payload = { n: '😀' };
    const pg = '{"n": "😀"}';
    expect(pg.length).toBeLessThan(Buffer.byteLength(pg, 'utf8'));
    expect(storedJsonbBytes(payload)).toBe(Buffer.byteLength(pg, 'utf8'));
  });
});

describe('incomingStoredBytes', () => {
  it('counts a favorite payload plus its id and username', () => {
    const payload = { destName: 'park', blob: 'x'.repeat(100) };
    expect(incomingStoredBytes(schema.favorites, { id: 'f1', username: 'alice', payload })).toBe(
      storedJsonbBytes(payload) + 'f1alice'.length,
    );
  });

  it('counts visit and history text beside the polylines', () => {
    const routeCoords = [[60.1, 24.9], [60.2, 25.0]];
    const returnRouteCoords = [[60.2, 25.0], [60.1, 24.9]];
    const row = {
      routeCoords, returnRouteCoords,
      destName: 'x'.repeat(2000), startLabel: 'y'.repeat(500), tripMode: 'z'.repeat(500),
    };
    const coords = storedJsonbBytes(routeCoords) + storedJsonbBytes(returnRouteCoords);
    expect(incomingStoredBytes(schema.history, row)).toBe(coords + 3000);
    expect(incomingStoredBytes(schema.visits, { ...row, poiCategory: 'p'.repeat(500) })).toBe(
      coords + 3500,
    );
  });

  it('counts saved-location text as UTF-8 bytes', () => {
    expect(incomingStoredBytes(schema.savedLocations, { label: 'Töölö', value: '60,25' })).toBe(13);
  });

  it('counts a null or absent column, and a fixed-width one, as 0', () => {
    expect(incomingStoredBytes(schema.visits, { destName: null, distance: 5, date: 'x' })).toBe(0);
  });

  it('throws on a table that is not a cloud section', () => {
    expect(() => incomingStoredBytes(schema.accounts, {})).toThrow(/accounts/);
  });
});

describe('estimateRowStoredBytes', () => {
  it('throws on a table that is not a cloud section instead of measuring visits', async () => {
    const db = fakeDb([{ bytes: 4096 }]);
    await expect(estimateRowStoredBytes(db, schema.accounts, 'u', 'id')).rejects.toThrow(/accounts/);
  });
});

describe('wouldExceedStoredBudget', () => {
  it('rejects a growth that would land above the budget', () => {
    expect(wouldExceedStoredBudget(1, MAX_STORED_BYTES, 0)).toBe(true);
    expect(wouldExceedStoredBudget(100, MAX_STORED_BYTES - 50, 0)).toBe(true);
  });

  it('allows a write that lands exactly on the budget', () => {
    expect(wouldExceedStoredBudget(50, MAX_STORED_BYTES - 50, 0)).toBe(false);
  });

  it('allows shrinks and no-ops even when already over budget', () => {
    expect(wouldExceedStoredBudget(500, MAX_STORED_BYTES + 500, 400)).toBe(true); // growth
    expect(wouldExceedStoredBudget(100, MAX_STORED_BYTES + 500, 100)).toBe(false); // no-op
    expect(wouldExceedStoredBudget(50, MAX_STORED_BYTES + 500, 100)).toBe(false); // shrink
  });

  it('allows a 0-byte write at or over the budget', () => {
    expect(wouldExceedStoredBudget(0, MAX_STORED_BYTES, 0)).toBe(false);
    expect(wouldExceedStoredBudget(0, MAX_STORED_BYTES + 1, 0)).toBe(false);
  });

  it('uses an explicit budget instead of MAX_STORED_BYTES (finding #12626)', () => {
    // Import's route test passes a tiny cap because a live body cannot reach
    // the production quota. The same incoming total is over that cap and under
    // the real one.
    expect(wouldExceedStoredBudget(10, 0, 0, 9)).toBe(true);
    expect(wouldExceedStoredBudget(9, 0, 0, 9)).toBe(false);
    expect(wouldExceedStoredBudget(10, 0, 0, MAX_STORED_BYTES)).toBe(false);
  });
});

// resultRows accepts drizzle array results and node-postgres `{ rows }`. If the
// adapter shape is missed, bytesFrom returns 0 and GET ?geometry=full skips
// the 413 (finding #7776). Fake-db is enough — the integration 413 case stays
// in account-data-budget.test.ts.
describe('estimateStoredSnapshotBytes result-shape fallbacks (finding #7776)', () => {
  it('reads bytes from an array result', async () => {
    expect(await estimateStoredSnapshotBytes(fakeDb([{ bytes: 4096 }]), 'u')).toBe(4096);
  });

  it('reads bytes from a { rows } result', async () => {
    expect(
      await estimateStoredSnapshotBytes(fakeDb({ rows: [{ bytes: 4096 }] }), 'u'),
    ).toBe(4096);
  });

  it('coerces a numeric string (pg SUM often comes back as text)', async () => {
    expect(await estimateStoredSnapshotBytes(fakeDb([{ bytes: '4096' }]), 'u')).toBe(4096);
    expect(
      await estimateStoredSnapshotBytes(fakeDb({ rows: [{ bytes: '4096' }] }), 'u'),
    ).toBe(4096);
  });

  it('returns 0 for empty, malformed, and non-numeric results', async () => {
    const emptyish = [
      [],
      {},
      { rows: [] },
      { rows: 'nope' },
      null,
      undefined,
      [{ bytes: 'not-a-number' }],
      [{ bytes: undefined }],
      [{ bytes: NaN }],
      [{ bytes: Infinity }],
      { rows: [{ bytes: 'nope' }] },
    ];
    for (const result of emptyish) {
      expect(await estimateStoredSnapshotBytes(fakeDb(result), 'u')).toBe(0);
    }
  });

  it('a 0-byte estimate cannot trip the GET 413 gate', async () => {
    const bytes = await estimateStoredSnapshotBytes(fakeDb([{ bytes: 'nope' }]), 'u');
    expect(bytes).toBe(0);
    // account-data.ts: if (bytes > GET_SNAPSHOT_MAX_BYTES) return 413
    expect(bytes > GET_SNAPSHOT_MAX_BYTES).toBe(false);
  });
});

