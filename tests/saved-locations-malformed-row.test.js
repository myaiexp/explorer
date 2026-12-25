/**
 * Tests for saved-locations.js meeting a stored row it cannot draw or match.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { starFill, installSavedLocationsStubs } from './helpers/saved-locations-stubs.js';
import { storedSection } from './helpers/sync-readers.js';

let deleteCalls;

beforeEach(() => {
  ({ deleteCalls } = installSavedLocationsStubs());
});

describe('a malformed stored row', () => {
  const HOME = { id: 'a', label: 'Home', value: 'Jyväskylä' };
  // Rows no saved location can be drawn or matched from: not an object, or no address.
  const JUNK = [null, 7, 'Jyväskylä', ['Jyväskylä'], { id: 'x', label: 'No value' }, { id: 'y', label: 'N', value: 5 }];
  let warn;

  beforeEach(() => {
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    localStorage.setItem(SAVED_LOCATIONS_KEY, JSON.stringify([...JUNK, HOME]));
  });
  afterEach(() => { warn.mockRestore(); });

  const labels = () =>
    [...document.querySelectorAll('.saved-location-label')].map((el) => el.textContent);

  test('is skipped with one warning while the good row still renders', () => {
    expect(() => window.renderSavedLocations()).not.toThrow();

    expect(labels()).toEqual(['Home']);
    expect(warn).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/skipped 6/));
  });

  test('does not stop the star from finding the good row', () => {
    document.getElementById('location').value = 'Jyväskylä';

    expect(() => window.updateSaveLocationBtn()).not.toThrow();

    expect(starFill()).toBe('#fbbf24');
  });

  test('is left in storage when the good row is removed by the star', () => {
    document.getElementById('location').value = 'Jyväskylä';

    window.toggleSaveLocation();

    expect(storedSection(SAVED_LOCATIONS_KEY)).toEqual(JUNK);
    expect(deleteCalls).toEqual([{ section: 'savedLocations', id: 'a' }]);
  });

  test('does not shift select or delete onto the wrong row', () => {
    window.renderSavedLocations();

    document.querySelector('.saved-location-item').click();
    expect(document.getElementById('location').value).toBe('Jyväskylä');

    document.querySelector('.saved-location-item .history-delete').click();
    expect(storedSection(SAVED_LOCATIONS_KEY)).toEqual(JUNK);
    expect(deleteCalls).toEqual([{ section: 'savedLocations', id: 'a' }]);
  });

  test('with an address but no label is shown by its address', () => {
    localStorage.setItem(SAVED_LOCATIONS_KEY, JSON.stringify([{ id: 'b', value: 'Tampere' }]));

    window.renderSavedLocations();

    expect(labels()).toEqual(['Tampere']);
    expect(warn).not.toHaveBeenCalled();
  });
});

test.each(['{corrupt', '{"id":"a"}'])('an unreadable stored list (%s) is replaced by the new location', (raw) => {
  localStorage.setItem(SAVED_LOCATIONS_KEY, raw);
  document.getElementById('location').value = 'Tampere';

  window.toggleSaveLocation();

  expect(storedSection(SAVED_LOCATIONS_KEY).map((s) => s.value)).toEqual(['Tampere']);
});
