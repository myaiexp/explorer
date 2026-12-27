/**
 * Tests for what a visits import tells the user: applyImportedVisits' toast, and
 * importVisits' FileReader/error plumbing.
 *
 * These pin an audit fix: one try block wrapped parse, persist, sync, consent,
 * toast and both re-renders, so ANY failure was reported as "invalid JSON file"
 * and swallowed with no console trace, hiding that a partial import had already
 * happened.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';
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

describe('applyImportedVisits — one honest toast', () => {
  test('a clean import reports the added count as a success', () => {
    applyImportedVisits([validRow(), validRow({ id: 'v2' })]);
    expect(toasts).toEqual({ ...NO_TOASTS, successes: ['Added 2 new visits.'] });
  });

  test('singular wording for a single visit', () => {
    applyImportedVisits([validRow()]);
    expect(toasts.successes).toEqual(['Added 1 new visit.']);
  });

  test('skipped rows are reported in the SAME toast as the added count', () => {
    // One warning carries both counts. A success toast plus a warning toast would
    // be joined on screen (toast.js, same task), but shown for both timeouts added.
    applyImportedVisits([validRow(), validRow({ id: 'bad', destLat: 'x' })]);

    expect(toasts).toEqual({
      ...NO_TOASTS, warnings: ['Added 1 new visit. Skipped 1 malformed entry.'],
    });
  });

  test('plural wording for multiple skipped entries', () => {
    applyImportedVisits([validRow({ startLat: null }), validRow({ id: 'b', distance: 'far' })]);
    expect(toasts.warnings).toEqual(['Added 0 new visits. Skipped 2 malformed entries.']);
  });
});

describe('importVisits — file plumbing', () => {
  // importVisits only reads event.target.files[0] and writes event.target.value,
  // so a plain object is a faithful stand-in for the <input type=file> event.
  function fakeEvent(text) {
    return {
      target: {
        files: [new File([text], 'walks.json', { type: 'application/json' })],
        value: 'C:\\fakepath\\walks.json',
      },
    };
  }

  async function importText(text) {
    const event = fakeEvent(text);
    importVisits(event);
    // FileReader resolves off the event loop.
    await vi.waitFor(() => expect(Object.values(toasts).flat().length + renders).toBeGreaterThan(0));
    return event;
  }

  test('a well-formed file imports through to storage', async () => {
    const event = await importText(JSON.stringify([validRow()]));

    expect(storedSection(VISITS_KEY).map((v) => v.id)).toEqual(['v1']);
    expect(toasts).toEqual({ ...NO_TOASTS, successes: ['Added 1 new visit.'] });
    // The picker is reset so re-selecting the same file fires another change.
    expect(event.target.value).toBe('');
  });

  test('unparseable JSON reports a bad file and persists nothing', async () => {
    const event = await importText('{not json');

    expect(toasts).toEqual({ ...NO_TOASTS, errors: ['Failed to import: invalid JSON file.'] });
    expect(storedSection(VISITS_KEY)).toEqual([]);
    expect(mutations).toHaveLength(0);
    expect(event.target.value).toBe('');
  });

  test('valid JSON that is not an array gets its own message', async () => {
    // Distinct from the parse failure: the file parsed fine, it is just the wrong
    // shape — reporting "invalid JSON" here is the mislabeling the audit flagged.
    const event = await importText(JSON.stringify({ visits: [validRow()] }));

    expect(toasts).toEqual({
      ...NO_TOASTS, errors: ['Failed to import: expected a JSON array of walks.'],
    });
    expect(storedSection(VISITS_KEY)).toEqual([]);
    expect(event.target.value).toBe('');
  });

  test('a JSON string is refused too, though it can be looped over like a list', async () => {
    await importText(JSON.stringify('walks'));

    expect(toasts).toEqual({
      ...NO_TOASTS, errors: ['Failed to import: expected a JSON array of walks.'],
    });
    expect(renders).toBe(0);
  });

  test('no file selected is a silent no-op', () => {
    const event = { target: { files: [], value: 'x' } };
    importVisits(event);
    expect(toasts).toEqual(NO_TOASTS);
    expect(storedSection(VISITS_KEY)).toEqual([]);
  });
});
