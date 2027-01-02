/**
 * Rows of the three stored lists (history, favorites, saved locations) clicked
 * after another tab changed the stored array under them. Nothing re-renders on
 * another tab's write, so a click has to act on the entry the row shows, wherever
 * that entry now sits in storage.
 *
 * storage, sync-helpers and list-item are real; only the cloud outbox, the map
 * restore and the form collaborators are faked.
 */

import { describe, test, expect, beforeEach } from 'vitest';
import { loadScripts } from './helpers/load.js';

let mutations;
let restored;

beforeEach(() => {
  localStorage.clear();
  document.body.innerHTML =
    '<input id="location" value="">' +
    '<button id="saveLocationBtn"><svg fill="none"></svg></button>' +
    '<div id="savedLocations"></div>' +
    '<button id="favoriteBtn"></button>' +
    '<div id="favoritesSection"><div id="favoritesList"></div></div>' +
    '<div id="historySection"><div id="historyList"></div><button id="historyMoreBtn"></button></div>';

  mutations = [];
  restored = [];
  globalThis.WanderSync = {
    mutate: (section, op, id) => { mutations.push({ section, op, id }); },
    getState: () => ({ state: 'bound' }),
  };
  globalThis.getCurrentSession = () => null;
  globalThis.restoreResult = (entry) => { restored.push(entry); };
  globalThis.saveSettings = () => {};

  loadScripts('storage', 'sync-helpers', 'list-item', 'history', 'favorites', 'saved-locations');
});

const trip = (id, n) => ({
  id, destLat: 60 + n, destLng: 25, destName: `Dest ${n}`, date: `2026-01-0${9 - n}T00:00:00Z`, distance: n,
});
const place = (id, n) => ({ id, label: `Place ${n}`, value: `Street ${n}` });

const LISTS = [
  { section: 'history', key: 'walk_history', listId: 'historyList', make: trip, render: () => renderHistorySection() },
  { section: 'favorites', key: 'walk_favorites', listId: 'favoritesList', make: trip, render: () => renderFavoritesSection() },
  { section: 'savedLocations', key: 'walk_saved_locations', listId: 'savedLocations', make: place, render: () => renderSavedLocations() },
];

const withoutId = ({ id, ...rest }) => rest;

describe.each(LISTS)('$section: × on a row rendered before another tab wrote', ({ section, key, listId, make, render }) => {
  const store = (rows) => localStorage.setItem(key, JSON.stringify(rows));
  const stored = () => JSON.parse(localStorage.getItem(key));
  const rows = () => document.getElementById(listId).children;
  const clickDelete = (i) => rows()[i].querySelector('.history-delete').click();

  test('deletes the clicked row, not the one now at its position', () => {
    const [a, b] = [make('a', 1), make('b', 2)];
    store([a, b]);
    render();
    store([make('new', 0), a, b]);

    clickDelete(0);

    expect(stored().map((r) => r.id)).toEqual(['new', 'b']);
    expect(mutations).toEqual([{ section, op: 'delete', id: 'a' }]);
    expect(rows()).toHaveLength(2);
  });

  test('a row the other tab already deleted is only cleared from the list', () => {
    const [a, b] = [make('a', 1), make('b', 2)];
    store([a, b]);
    render();
    store([a]);

    clickDelete(1);

    expect(stored()).toEqual([a]);
    expect(mutations).toEqual([]);
    expect(rows()).toHaveLength(1);
  });

  test('finds a row whose numeric id the other tab stored as a string', () => {
    store([make(7, 1), make(8, 2)]);
    render();
    store([make('new', 0), make('7', 1), make('8', 2)]);

    clickDelete(0);

    expect(stored().map((r) => r.id)).toEqual(['new', '8']);
  });

  test('finds a row without an id by its content', () => {
    const [a, b] = [withoutId(make(null, 1)), withoutId(make(null, 2))];
    store([a, b]);
    render();
    store([make('new', 0), a, b]);

    clickDelete(1);

    expect(stored()).toEqual([make('new', 0), a]);
  });

  test('finds a row the other tab has since given an id, and deletes that id', () => {
    store([withoutId(make(null, 1)), withoutId(make(null, 2))]);
    render();
    store([make('new', 0), make('u1', 1), make('u2', 2)]);

    clickDelete(0);

    expect(stored().map((r) => r.id)).toEqual(['new', 'u2']);
    expect(mutations).toEqual([{ section, op: 'delete', id: 'u1' }]);
  });

  test('of two rows sharing an id, deletes the one clicked', () => {
    const [first, second] = [make('dup', 1), make('dup', 2)];
    store([first, second]);
    render();

    clickDelete(1);

    expect(stored()).toEqual([first]);
  });

  test('of two rows that differ only in their id, deletes the one clicked', () => {
    store([make('a', 1), make('b', 1)]);
    render();

    clickDelete(1);

    expect(stored().map((r) => r.id)).toEqual(['a']);
    expect(mutations).toEqual([{ section, op: 'delete', id: 'b' }]);
  });

  test('finds a row by id after its other fields changed', () => {
    const [a, b] = [make('a', 1), make('b', 2)];
    store([a, b]);
    render();
    store([make('new', 0), { ...a, updatedAt: '2026-02-01T00:00:00Z' }, b]);

    clickDelete(0);

    expect(stored().map((r) => r.id)).toEqual(['new', 'b']);
  });
});

describe.each(LISTS.slice(0, 2))('$section: restoring a row rendered before another tab wrote', ({ key, listId, make, render }) => {
  test.each([
    ['prepended a row', [make('new', 0), make('a', 1)]],
    ['deleted the row', []],
  ])('opens the walk shown on the row when the other tab %s', (_, after) => {
    localStorage.setItem(key, JSON.stringify([make('a', 1)]));
    render();
    localStorage.setItem(key, JSON.stringify(after));

    document.querySelector(`#${listId} .history-item-name`).click();

    expect(restored).toEqual([make('a', 1)]);
  });
});
