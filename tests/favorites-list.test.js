/**
 * Tests for favorites.js's list rendering, plus name-vs-× clicks through real
 * list-item.js.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';
import { installFavoritesStubs } from './helpers/favorites-stubs.js';
import { storedSection } from './helpers/sync-readers.js';

let deleteCalls;
let restored;

beforeEach(() => {
  ({ deleteCalls, restored } = installFavoritesStubs(() => null));
});

describe('renderFavoritesSection: visibility + rebuild', () => {
  test('adds .visible and renders one item per favorite when non-empty', () => {
    localStorage.setItem(FAVORITES_KEY, JSON.stringify([
      { id: 'a', destLat: 1, destLng: 1, destName: 'A' },
      { id: 'b', destLat: 2, destLng: 2, destName: 'B' },
    ]));

    window.renderFavoritesSection();

    expect(document.getElementById('favoritesSection').classList.contains('visible')).toBe(true);
    expect(document.getElementById('favoritesList').children).toHaveLength(2);
  });

  test('removes .visible when there are no favorites', () => {
    document.getElementById('favoritesSection').classList.add('visible'); // stale from a prior render
    localStorage.setItem(FAVORITES_KEY, JSON.stringify([]));

    window.renderFavoritesSection();

    expect(document.getElementById('favoritesSection').classList.contains('visible')).toBe(false);
  });

  test('rebuilds the list rather than appending to it across renders', () => {
    localStorage.setItem(FAVORITES_KEY, JSON.stringify([
      { id: 'a', destLat: 1, destLng: 1, destName: 'A' },
      { id: 'b', destLat: 2, destLng: 2, destName: 'B' },
    ]));
    window.renderFavoritesSection();
    expect(document.getElementById('favoritesList').children).toHaveLength(2);

    localStorage.setItem(FAVORITES_KEY, JSON.stringify([
      { id: 'a', destLat: 1, destLng: 1, destName: 'A' },
    ]));
    window.renderFavoritesSection();

    // If the list were appended-to instead of replaced, this would be 3.
    expect(document.getElementById('favoritesList').children).toHaveLength(1);
  });

  test('a row without finite dest coords is skipped instead of aborting first paint', () => {
    // destLat.toFixed on a missing/non-number dest threw out of
    // app.js's top-level init and skipped history, hash restore, and later work.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    localStorage.setItem(FAVORITES_KEY, JSON.stringify([
      { id: 'good', destLat: 1, destLng: 1, destName: 'A' },
      { id: 'bad', destName: null },
      { id: 'wrapped', payload: [] },
    ]));

    expect(() => window.renderFavoritesSection()).not.toThrow();

    expect(document.getElementById('favoritesSection').classList.contains('visible')).toBe(true);
    expect(document.getElementById('favoritesList').children).toHaveLength(1);
    expect(document.getElementById('favoritesList').children[0]
      .querySelector('.history-item-name').textContent).toBe('A');
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/skipped 2/));
    warn.mockRestore();
  });

  test('when every row is unusable the section hides rather than staying empty-visible', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    document.getElementById('favoritesSection').classList.add('visible');
    localStorage.setItem(FAVORITES_KEY, JSON.stringify([
      { id: 'bad', destLat: 'x', destLng: 1 },
    ]));

    expect(() => window.renderFavoritesSection()).not.toThrow();

    expect(document.getElementById('favoritesSection').classList.contains('visible')).toBe(false);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/skipped 1/));
    warn.mockRestore();
  });
});

function itemAt(i) {
  return document.getElementById('favoritesList').children[i];
}

describe('renderFavoritesSection: name vs × clicks (real list-item.js)', () => {
  test('clicking the name restores that row; clicking × deletes it without restoring', () => {
    localStorage.setItem(FAVORITES_KEY, JSON.stringify([
      { id: 'a', destLat: 1, destLng: 1, destName: 'Park', distance: 1.5 },
      { id: 'b', destLat: 2, destLng: 2, destName: 'Lake', distance: 2 },
    ]));
    window.renderFavoritesSection();

    itemAt(0).querySelector('.history-item-name').click();
    expect(restored.map((e) => e.id)).toEqual(['a']);

    itemAt(1).querySelector('.history-delete').click();
    expect(storedSection(FAVORITES_KEY).map((f) => f.id)).toEqual(['a']);
    expect(restored.map((e) => e.id)).toEqual(['a']); // × must stopPropagation
    expect(deleteCalls).toEqual([{ section: 'favorites', id: 'b' }]);
  });

  test('a skipped malformed row does not shift restore/delete onto the wrong favorite', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    localStorage.setItem(FAVORITES_KEY, JSON.stringify([
      { id: 'a', destLat: 1, destLng: 1, destName: 'A' },
      { id: 'bad', destName: null },
      { id: 'c', destLat: 3, destLng: 3, destName: 'C' },
    ]));
    window.renderFavoritesSection();
    expect(document.getElementById('favoritesList').children).toHaveLength(2);

    itemAt(1).querySelector('.history-item-name').click();
    expect(restored.map((e) => e.id)).toEqual(['c']);

    itemAt(1).querySelector('.history-delete').click();
    expect(storedSection(FAVORITES_KEY).map((f) => f.id)).toEqual(['a', 'bad']);
    expect(deleteCalls).toEqual([{ section: 'favorites', id: 'c' }]);
    warn.mockRestore();
  });
});
