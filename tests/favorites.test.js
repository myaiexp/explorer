/**
 * Tests for favorites.js — the star-button add/remove CRUD paths, deletion, and
 * destination matching.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';
import { installFavoritesStubs } from './helpers/favorites-stubs.js';
import { storedSection } from './helpers/sync-readers.js';

let putCalls;
let deleteCalls;
let setWriteOk;
let currentSession;

// Minimal session fixture: destLat/destLng drive sameFavoriteDest; id/date
// stand in for what the real snapshotSession would stamp via crypto.randomUUID
// + new Date().toISOString() (stubbed in helpers/favorites-stubs.js to a shallow copy).
function session(overrides) {
  return {
    id: 's1',
    date: '2026-01-01T00:00:00.000Z',
    startLat: 60, startLng: 25, startLabel: 'Home',
    destLat: 60.1, destLng: 25.1, destName: 'Park',
    tripMode: 'round', distance: 3,
    ...overrides,
  };
}

beforeEach(() => {
  currentSession = null;
  ({ putCalls, deleteCalls, setWriteOk } = installFavoritesStubs(() => currentSession));
});

describe('toggleFavorite: add/remove round trip', () => {
  test('first call stores the favorite, marks the button active, and mirrors exactly one put', () => {
    currentSession = session({ id: 42, destLat: 60.1, destLng: 25.1 });
    window.toggleFavorite();

    const favs = storedSection(FAVORITES_KEY);
    expect(favs).toHaveLength(1);
    expect(favs[0].id).toBe(42);
    expect(document.getElementById('favoriteBtn').classList.contains('active')).toBe(true);
    // put does NOT coerce the id — it forwards newFav.id through as-is.
    expect(putCalls).toEqual([{ section: 'favorites', id: 42 }]);
    expect(deleteCalls).toHaveLength(0);
  });

  test('a second call for the same destination removes it, drops .active, and mirrors a delete with the id cast to a string', () => {
    currentSession = session({ id: 42, destLat: 60.1, destLng: 25.1 });
    window.toggleFavorite(); // add
    putCalls.length = 0; // isolate the second call's mirror

    window.toggleFavorite(); // same dest → remove

    expect(storedSection(FAVORITES_KEY)).toHaveLength(0);
    expect(document.getElementById('favoriteBtn').classList.contains('active')).toBe(false);
    // delete DOES coerce via String(removed.id) — 42 (number) becomes '42'
    // (string), unlike the put path above. This asymmetry is deliberate in
    // the source (matches the String() cast history.js also applies); pin it
    // so a refactor that "cleans up" one call site without the other is caught.
    expect(deleteCalls).toEqual([{ section: 'favorites', id: '42' }]);
    expect(putCalls).toHaveLength(0);
  });
});

describe('the list on screen follows the star', () => {
  const listed = () => [...document.querySelectorAll('#favoritesList .history-item')].length;
  const sectionShown = () => document.getElementById('favoritesSection').classList.contains('visible');

  test('adding lists the place and offers cloud backup; removing it empties the list and offers nothing', () => {
    globalThis.maybeRequestConsent = vi.fn();
    currentSession = session();
    window.toggleFavorite();
    expect(listed()).toBe(1);
    expect(sectionShown()).toBe(true);
    expect(globalThis.maybeRequestConsent).toHaveBeenCalledTimes(1);

    window.toggleFavorite();
    expect(sectionShown()).toBe(false);
    expect(globalThis.maybeRequestConsent).toHaveBeenCalledTimes(1);
  });

  test('deleting the place on screen from the list turns its star off', () => {
    currentSession = session();
    window.toggleFavorite();
    window.deleteFavorite(storedSection(FAVORITES_KEY)[0], { stopPropagation() {} });
    expect(document.getElementById('favoriteBtn').classList.contains('active')).toBe(false);
  });

  test('opening a listed place turns its star on', () => {
    localStorage.setItem(FAVORITES_KEY, JSON.stringify([session({ id: 'a' })]));
    window.renderFavoritesSection();
    globalThis.restoreResult = (entry) => { currentSession = entry; };
    document.querySelector('#favoritesList .history-item').click();
    expect(document.getElementById('favoriteBtn').classList.contains('active')).toBe(true);
  });
});

describe('sameFavoriteDest: matches by dest coords at 6-decimal precision', () => {
  test('a dest differing only past the 6th decimal rounds to the same favorite (toggle removes, no duplicate)', () => {
    // 62.1234561 and 62.1234564 differ at the 7th decimal digit (1 vs 4) but
    // both round DOWN there, so toFixed(6) agrees for both. sameFavoriteDest
    // must treat these as the SAME destination.
    expect((62.1234561).toFixed(6)).toBe('62.123456');
    expect((62.1234564).toFixed(6)).toBe('62.123456');

    currentSession = session({ id: 'p', destLat: 62.1234561, destLng: 25 });
    window.toggleFavorite(); // adds
    expect(storedSection(FAVORITES_KEY)).toHaveLength(1);

    // The matching branch deletes the STORED favorite's id ('p'), not this
    // session's id — the session's own id is irrelevant to the match.
    currentSession = session({ id: 'not-used-by-the-match-branch', destLat: 62.1234564, destLng: 25 });
    window.toggleFavorite(); // matches the stored favorite → removes, does not add a 2nd

    expect(storedSection(FAVORITES_KEY)).toHaveLength(0);
    expect(deleteCalls).toEqual([{ section: 'favorites', id: 'p' }]);
  });

  // 62.123456 and 62.123457 differ in the 6th decimal digit itself — no rounding
  // ambiguity, toFixed(6) disagrees, so these are different dests.
  test.each([
    ['latitude', { destLat: 62.123456, destLng: 25 }, { destLat: 62.123457, destLng: 25 }],
    ['longitude', { destLat: 62, destLng: 25.123456 }, { destLat: 62, destLng: 25.123457 }],
  ])('a dest whose %s alone differs at the 6th decimal is a distinct favorite (toggle adds a second entry)', (_axis, one, other) => {
    currentSession = session({ id: 'q', ...one });
    window.toggleFavorite(); // adds #1

    currentSession = session({ id: 'r', ...other });
    window.toggleFavorite(); // adds #2 — distinct destination, no match found

    expect(storedSection(FAVORITES_KEY)).toHaveLength(2);
    expect(deleteCalls).toHaveLength(0);
  });
});

describe('toggleFavorite: new favorites go to the head', () => {
  test('after adding two different destinations, the most recent is at index 0', () => {
    currentSession = session({ id: 'first', destLat: 60, destLng: 25 });
    window.toggleFavorite();
    currentSession = session({ id: 'second', destLat: 61, destLng: 26 });
    window.toggleFavorite();

    expect(storedSection(FAVORITES_KEY).map((f) => f.id)).toEqual(['second', 'first']);
  });
});

describe('toggleFavorite: hard-quota write failure', () => {
  test('a failed put leaves the star inactive and stores nothing', () => {
    setWriteOk(false);
    currentSession = session({ id: 42, destLat: 60.1, destLng: 25.1 });
    window.toggleFavorite();

    expect(storedSection(FAVORITES_KEY)).toHaveLength(0);
    expect(document.getElementById('favoriteBtn').classList.contains('active')).toBe(false);
    expect(putCalls).toHaveLength(0);
  });

  test('a failed delete leaves the row and keeps the star active', () => {
    currentSession = session({ id: 42, destLat: 60.1, destLng: 25.1 });
    window.toggleFavorite(); // add succeeds
    expect(storedSection(FAVORITES_KEY)).toHaveLength(1);
    setWriteOk(false);

    window.toggleFavorite(); // remove fails

    expect(storedSection(FAVORITES_KEY)).toHaveLength(1);
    expect(document.getElementById('favoriteBtn').classList.contains('active')).toBe(true);
    expect(deleteCalls).toHaveLength(0);
  });
});

describe('deleteFavorite', () => {
  test("deletes the given entry's row, leaves the others in order, mirrors the deleted row's id as a string, and stops propagation", () => {
    // Seed directly — this path is reached from a list-item click, not toggleFavorite.
    const seed = [
      { id: 'a', destLat: 1, destLng: 1 },
      { id: 7, destLat: 2, destLng: 2 },
      { id: 'c', destLat: 3, destLng: 3 },
    ];
    localStorage.setItem(FAVORITES_KEY, JSON.stringify(seed));

    let stopped = false;
    const fakeEvent = { stopPropagation: () => { stopped = true; } };

    window.deleteFavorite(seed[1], fakeEvent); // the middle row

    expect(stopped).toBe(true);
    expect(storedSection(FAVORITES_KEY).map((f) => f.id)).toEqual(['a', 'c']);
    // The list delete also runs through String(removed.id).
    expect(deleteCalls).toEqual([{ section: 'favorites', id: '7' }]);
  });
});

describe('updateFavoriteBtn: reflects favorite state both ways', () => {
  test('turns .active on when the current session matches a stored favorite', () => {
    localStorage.setItem(FAVORITES_KEY, JSON.stringify([{ id: 'a', destLat: 60.5, destLng: 25.5 }]));
    currentSession = session({ destLat: 60.5, destLng: 25.5 });

    window.updateFavoriteBtn();

    expect(document.getElementById('favoriteBtn').classList.contains('active')).toBe(true);
  });

  test('turns .active off when the current session does not match any stored favorite', () => {
    localStorage.setItem(FAVORITES_KEY, JSON.stringify([{ id: 'a', destLat: 60.5, destLng: 25.5 }]));
    document.getElementById('favoriteBtn').classList.add('active'); // stale state from a prior dest
    currentSession = session({ destLat: 1, destLng: 1 });

    window.updateFavoriteBtn();

    expect(document.getElementById('favoriteBtn').classList.contains('active')).toBe(false);
  });

  test('turns .active off when there is no current session at all', () => {
    document.getElementById('favoriteBtn').classList.add('active'); // stale state
    currentSession = null;

    window.updateFavoriteBtn();

    expect(document.getElementById('favoriteBtn').classList.contains('active')).toBe(false);
  });
});

describe('sameFavoriteDest / updateFavoriteBtn: a bad stored row does not throw', () => {
  test('sameFavoriteDest returns false when either side lacks finite dest coords', () => {
    const dest = session({ destLat: 60.1, destLng: 25.1 });
    expect(window.sameFavoriteDest({ destLat: undefined, destLng: 25.1 }, dest)).toBe(false);
    expect(window.sameFavoriteDest({ payload: 'x' }, dest)).toBe(false);
    expect(window.sameFavoriteDest(dest, { destLat: 60.1 })).toBe(false);
  });

  test('updateFavoriteBtn ignores a malformed stored favorite instead of throwing', () => {
    localStorage.setItem(FAVORITES_KEY, JSON.stringify([
      { id: 'bad' },
      { id: 'good', destLat: 60.5, destLng: 25.5 },
    ]));
    currentSession = session({ destLat: 60.5, destLng: 25.5 });

    expect(() => window.updateFavoriteBtn()).not.toThrow();
    expect(document.getElementById('favoriteBtn').classList.contains('active')).toBe(true);
  });

  test.each(['{corrupt', '{"id":"a"}'])('an unreadable stored list (%s) is replaced by the new favorite', (raw) => {
    localStorage.setItem(FAVORITES_KEY, raw);
    currentSession = session({ id: 'new' });

    window.toggleFavorite();

    expect(storedSection(FAVORITES_KEY).map((f) => f.id)).toEqual(['new']);
  });
});
