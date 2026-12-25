/**
 * Tests for what visits-io.js's applyImportedVisits lets into storage and the
 * outbox: the merge contract, malformed rows, and failures.
 *
 * These pin an audit fix: unvalidated rows used to be written to localStorage
 * and queued for upload before anything looked at them; a row missing
 * distance/startLat then threw in renderVisitedLayer, which also runs at
 * app.js's top level — so every later page load aborted part-way through init
 * with no in-app recovery.
 */

import { describe, test, expect, beforeEach } from 'vitest';
import { NO_TOASTS, installVisitsImportStubs } from './helpers/visits-import-stubs.js';
import { storedSection } from './helpers/sync-readers.js';
import { validRow } from './helpers/visit-row.js';

let mutations;
let toasts;
let renders;

beforeEach(() => {
  mutations = [];
  renders = 0;
  toasts = installVisitsImportStubs({
    onMutate: (m) => mutations.push(m),
    onRender: () => { renders++; },
  });
});

const puts = () => mutations.filter((m) => m.op === 'put');

describe('applyImportedVisits — merge contract', () => {
  test('appends new rows and mirrors exactly one put per row', () => {
    const result = applyImportedVisits([validRow(), validRow({ id: 'v2' })]);

    expect(result).toEqual({ added: 2, skipped: 0 });
    expect(storedSection(VISITS_KEY).map((v) => v.id)).toEqual(['v1', 'v2']);
    expect(mutations).toHaveLength(2);
    expect(mutations.every((m) => m.section === 'visits' && m.op === 'put')).toBe(true);
    expect(puts().map((m) => m.id)).toEqual(['v1', 'v2']);
    // The mirrored payload is the normalized row, not the raw file row.
    expect(puts()[0].data).toEqual(storedSection(VISITS_KEY)[0]);
    expect(globalThis.maybeRequestConsent).toHaveBeenCalled();
  });

  test('dedupes against ids already in storage', () => {
    localStorage.setItem(VISITS_KEY, JSON.stringify([validRow()]));

    const result = applyImportedVisits([validRow(), validRow({ id: 'v2' })]);

    expect(result.added).toBe(1);
    expect(storedSection(VISITS_KEY).map((v) => v.id)).toEqual(['v1', 'v2']);
    // No re-upload of the row the cloud already has.
    expect(puts().map((m) => m.id)).toEqual(['v2']);
  });

  test('a stored visit with a numeric legacy id is not added again', () => {
    // Visits saved before ids were UUIDs carry a Date.now() number, and an export
    // writes it as one. Only enabling cloud backup rewrites them (sync-repair.js).
    const legacy = validRow({ id: 1714500000000 });
    localStorage.setItem(VISITS_KEY, JSON.stringify([legacy]));

    expect(applyImportedVisits([legacy])).toEqual({ added: 0, skipped: 0 });
    expect(storedSection(VISITS_KEY)).toEqual([legacy]);
    expect(mutations).toHaveLength(0);
  });

  test('back-fills a missing id and mirrors under that same id', () => {
    // Legacy/foreign files predate ids; without a back-fill the row would upload
    // under `undefined` and the server would reject it.
    applyImportedVisits([validRow({ id: undefined })]);

    const row = storedSection(VISITS_KEY)[0];
    expect(typeof row.id).toBe('string');
    expect(row.id).not.toBe('');
    expect(puts()).toHaveLength(1);
    expect(puts()[0].id).toBe(row.id);
  });

  test('a traversal-shaped id is replaced, so it never reaches the outbox path', () => {
    // An imported id flows verbatim into the path of an authenticated PUT
    // (sync-flush.js). visit-shape rejects the shape and visits-io mints a fresh
    // uuid, so the row imports but the crafted segment is gone by the time it is
    // queued. sync.js's apiPath encoding is the second layer behind this.
    applyImportedVisits([validRow({ id: '../../accounts' })]);

    const row = storedSection(VISITS_KEY)[0];
    expect(row.id).not.toBe('../../accounts');
    expect(row.id).toMatch(/^[A-Za-z0-9._~-]+$/);
    expect(puts()).toHaveLength(1);
    expect(puts()[0].id).toBe(row.id);
  });

  test('id-less rows are each kept, and importing their file again adds them again', () => {
    // Nothing identifies an id-less row, so it is never treated as a duplicate:
    // keeping a walk twice is recoverable, dropping a distinct one is not.
    const file = [validRow({ id: undefined }), validRow({ id: undefined })];
    applyImportedVisits(file);
    expect(storedSection(VISITS_KEY)).toHaveLength(2);
    expect(applyImportedVisits(file)).toEqual({ added: 2, skipped: 0 });
    expect(new Set(storedSection(VISITS_KEY).map((v) => v.id)).size).toBe(4);
  });

  test('a repeated id within one file keeps the first row only', () => {
    // Two stored rows sharing an id would be one cloud row, the second put
    // overwriting the first. Same result as importing the rows as two files.
    const result = applyImportedVisits([
      validRow({ id: 'x' }),
      validRow({ id: 'x', destName: 'Other' }),
      validRow({ id: 'y' }),
    ]);

    expect(result).toEqual({ added: 2, skipped: 0 });
    expect(storedSection(VISITS_KEY).map((v) => [v.id, v.destName])).toEqual([['x', 'Harju'], ['y', 'Harju']]);
    expect(puts().map((m) => m.id)).toEqual(['x', 'y']);
  });

  test.each(['{corrupt', '{"id":"a"}'])('an unreadable stored list (%s) is replaced by the imported rows', (raw) => {
    localStorage.setItem(VISITS_KEY, raw);

    expect(applyImportedVisits([validRow()])).toEqual({ added: 1, skipped: 0 });
    expect(storedSection(VISITS_KEY).map((v) => v.id)).toEqual(['v1']);
  });

  test('re-importing the same exported file adds nothing', () => {
    const file = [validRow(), validRow({ id: 'v2' })];
    applyImportedVisits(file);
    mutations = [];

    const result = applyImportedVisits(file);

    expect(result).toEqual({ added: 0, skipped: 0 });
    expect(storedSection(VISITS_KEY)).toHaveLength(2);
    expect(mutations).toHaveLength(0);
  });

  test('re-renders the views so the import is visible without a reload', () => {
    applyImportedVisits([validRow()]);
    expect(renders).toBe(1);
    expect(globalThis.updateVisitedCounter).toHaveBeenCalled();
  });
});

describe('applyImportedVisits — malformed rows never reach storage', () => {
  test('a row missing distance is dropped, not persisted, not uploaded', () => {
    // This is the row that used to be written and queued, then throw in
    // renderVisitedLayer on visit.distance.toFixed(1) — and keep throwing on
    // every page load afterwards.
    const result = applyImportedVisits([validRow({ id: 'bad', distance: undefined })]);

    expect(result).toEqual({ added: 0, skipped: 1 });
    expect(storedSection(VISITS_KEY)).toEqual([]);
    expect(mutations).toHaveLength(0);
  });

  test('a row missing coords is dropped while its valid siblings import', () => {
    const result = applyImportedVisits([
      validRow({ id: 'good1' }),
      validRow({ id: 'bad', startLat: undefined }),
      validRow({ id: 'good2' }),
    ]);

    expect(result).toEqual({ added: 2, skipped: 1 });
    expect(storedSection(VISITS_KEY).map((v) => v.id)).toEqual(['good1', 'good2']);
    expect(puts().map((m) => m.id)).toEqual(['good1', 'good2']);
  });

  test('non-object entries are dropped', () => {
    const result = applyImportedVisits([null, 'walk', 42, [], validRow()]);
    expect(result).toEqual({ added: 1, skipped: 4 });
    expect(storedSection(VISITS_KEY)).toHaveLength(1);
  });

  test('a repairable row still imports, with the repair applied', () => {
    // Garbage geometry and a missing date are cosmetic; the walk is real.
    applyImportedVisits([validRow({ date: undefined, routeCoords: 'junk' })]);

    const row = storedSection(VISITS_KEY)[0];
    expect(row.routeCoords).toBeNull();
    expect(Number.isNaN(Date.parse(row.date))).toBe(false);
  });

  test('the whole file being malformed persists an empty merge, not junk', () => {
    const result = applyImportedVisits([{ nope: true }, { alsoNope: 1 }]);
    expect(result).toEqual({ added: 0, skipped: 2 });
    expect(storedSection(VISITS_KEY)).toEqual([]);
  });
});

describe('applyImportedVisits — failures are not relabeled', () => {
  test('a render throw propagates instead of masquerading as a bad file', () => {
    // The old single try block caught this and showed "invalid JSON file.",
    // swallowing the stack and hiding that the rows were already persisted.
    globalThis.renderVisitedLayer = () => { throw new Error('leaflet exploded'); };

    expect(() => applyImportedVisits([validRow()])).toThrow('leaflet exploded');
    expect(toasts.errors).toEqual([]);
  });

  test('a cloud-mirror throw propagates too', () => {
    globalThis.WanderSync = { mutate: () => { throw new Error('outbox full'); } };
    expect(() => applyImportedVisits([validRow()])).toThrow('outbox full');
  });
});

describe('applyImportedVisits — writeStoredArray failure', () => {
  // storage.js already toasts QUOTA_FULL when the write cannot be reclaimed.
  // Import must not then mutate the outbox or claim success for rows that
  // never landed — the desync path no prior consumer test forced red.
  test('does not mutate or toast success when the local write returns false', () => {
    globalThis.writeStoredArray = () => false;

    const result = applyImportedVisits([validRow(), validRow({ id: 'v2' })]);

    expect(result).toEqual({ added: 0, skipped: 0 });
    expect(mutations).toHaveLength(0);
    expect(toasts).toEqual(NO_TOASTS);
    expect(globalThis.maybeRequestConsent).not.toHaveBeenCalled();
    expect(globalThis.updateVisitedCounter).not.toHaveBeenCalled();
    expect(renders).toBe(0);
    expect(storedSection(VISITS_KEY)).toEqual([]);
  });
});
