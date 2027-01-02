// @vitest-environment jsdom
/**
 * Tests for share-link.js — hash encode/restore, clipboard copy, Finland gate.
 *
 * share-link.js is a non-module browser script; helpers/load.js evaluates it so
 * its free identifiers resolve to the stubs installed on globalThis. bbox.js
 * (inFinland), route-options.js (syncDistanceLabel) and saved-locations.js
 * (updateSaveLocationBtn) are real (SCRIPT_DEPS); buildAndDisplay / toast /
 * session / the stored saved locations are faked.
 *
 * These pin the audit cleanup: restoreFromHash's parse used to sit inside a
 * try/catch whose catch was unreachable (URLSearchParams/split/Number/isNaN have
 * no failure mode here), which forced the parsed values through a staging object
 * to escape the block. The early returns below are — and always were — the whole
 * malformed-link handling, so these cover every shape the catch pretended to.
 * Out-of-Finland coords are not malformed — they surface the same user-facing
 * error as resolveStart. copyRouteLink's clipboard path is covered here too.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';
import { stubClipboard } from './helpers/clipboard-stub.js';
import { loadScripts } from './helpers/load.js';
import { installToastStubs } from './helpers/toast-stubs.js';

let built;
let errors;
let successes;
let savedLocations;

const SESSION = {
  startLat: 62.1, startLng: 25.7, destLat: 62.2, destLng: 25.8,
  tripMode: 'round', destName: 'Harju',
};

beforeEach(() => {
  built = [];
  savedLocations = [];
  document.body.innerHTML =
    '<input id="location">' +
    '<button id="saveLocationBtn"><svg fill="none"></svg></button>' +
    '<input type="radio" name="tripMode" id="roundTrip" value="round" checked>' +
    '<input type="radio" name="tripMode" id="oneWay" value="one-way">' +
    '<label id="distanceLabel">Round-trip distance (km)</label>';
  location.hash = '';

  ({ errors, successes } = installToastStubs());
  globalThis.getCurrentSession = () => null;
  globalThis.getSavedLocations = () => savedLocations;
  globalThis.withLoading = async (fn) => { await fn(() => {}); return true; };
  globalThis.buildAndDisplay = async (...args) => { built.push(args); };
  loadScripts('share-link');
});

describe('restoreFromHash', () => {
  test('a well-formed link restores the route and the trip mode', async () => {
    location.hash = '#s=62.100000,25.700000&d=62.200000,25.800000&m=one-way&n=Harju';
    await restoreFromHash();

    expect(built).toHaveLength(1);
    const [startLat, startLng, destLat, destLng, opts] = built[0];
    expect([startLat, startLng, destLat, destLng]).toEqual([62.1, 25.7, 62.2, 25.8]);
    expect(opts.tripMode).toBe('one-way');
    expect(opts.destName).toBe('Harju');
    expect(document.getElementById('location').value).toBe('62.100000,25.700000');
    expect(document.getElementById('oneWay').checked).toBe(true);
    // Hash cleared so a reload doesn't re-trigger the restore.
    expect(location.hash).toBe('');
  });

  test('defaults to a round trip with no name when m/n are absent', async () => {
    location.hash = '#s=62.1,25.7&d=62.2,25.8';
    await restoreFromHash();

    expect(built[0][4].tripMode).toBe('round');
    expect(built[0][4].destName).toBe(null);
    expect(document.getElementById('roundTrip').checked).toBe(true);
  });

  test.each([
    ['one-way', 'roundTrip', 'One-way distance (km)'],
    ['round', 'oneWay', 'Round-trip distance (km)'],
  ])('a %s link relabels the distance field for its trip mode', async (mode, before, label) => {
    document.getElementById(before).checked = true;
    syncDistanceLabel();
    expect(document.getElementById('distanceLabel').textContent).not.toBe(label);

    location.hash = `#s=62.1,25.7&d=62.2,25.8&m=${mode}`;
    await restoreFromHash();

    expect(document.getElementById('distanceLabel').textContent).toBe(label);
  });

  test.each([
    ['fills for a saved start', '62.1,25.7', '#fbbf24'],
    ['empties for an unsaved start', 'Harju', 'none'],
  ])('the save-location star %s', async (_label, savedValue, fill) => {
    savedLocations = [{ id: 'sl-1', label: 'Home', value: savedValue }];
    document.getElementById('location').value = 'Harju';
    updateSaveLocationBtn();
    const star = document.querySelector('#saveLocationBtn svg');
    expect(star.getAttribute('fill')).not.toBe(fill);

    location.hash = '#s=62.1,25.7&d=62.2,25.8';
    await restoreFromHash();

    expect(star.getAttribute('fill')).toBe(fill);
  });

  // settings.js saves the form on 'change', so firing one here would replace the
  // user's own saved start and trip mode with the link's.
  test('fires no change event, so the link does not become the saved settings', async () => {
    const onChange = vi.fn();
    for (const id of ['location', 'roundTrip', 'oneWay']) {
      document.getElementById(id).addEventListener('change', onChange);
    }
    location.hash = '#s=62.1,25.7&d=62.2,25.8&m=one-way';
    await restoreFromHash();

    expect(built).toHaveLength(1);
    expect(onChange).not.toHaveBeenCalled();
  });

  // The session built from a link is saved and backed up, so the link cannot
  // choose text the backup server is unable to store.
  test.each([
    ['NUL', 'a%00b', 'a b'],
    ['newline and escape', 'a%0A%1Bb', 'a b'],
    ['C1 control', 'a%C2%85b', 'a b'],
    ['nothing but control characters', '%00%01', null],
    ['letters outside ASCII', '%C3%84ij%C3%A4l%C3%A4 %F0%9F%8C%B2', 'Äijälä 🌲'],
  ])('destination name: %s', async (_label, encoded, expected) => {
    location.hash = `#s=62.1,25.7&d=62.2,25.8&n=${encoded}`;
    await restoreFromHash();
    expect(built[0][4].destName).toBe(expected);
  });

  test('a trip mode that is not one of the two is a round trip', async () => {
    location.hash = '#s=62.1,25.7&d=62.2,25.8&m=round%00';
    await restoreFromHash();
    expect(built[0][4].tripMode).toBe('round');
    expect(document.getElementById('roundTrip').checked).toBe(true);
  });

  test.each([
    ['no hash at all', ''],
    ['missing dest', '#s=62.1,25.7'],
    ['missing start', '#d=62.2,25.8'],
    ['non-numeric coords', '#s=abc,def&d=62.2,25.8'],
    // Number('') is 0 — a half-empty pair must not restore as lng 0.
    ['half-empty coord pair', '#s=62.1,&d=62.2,25.8'],
    ['single-value coord', '#s=62.1&d=62.2,25.8'],
    ['three-value coord', '#s=62.1,25.7,3&d=62.2,25.8'],
    ['unrelated hash', '#settings'],
  ])('silently no-ops on a malformed link: %s', async (_label, hash) => {
    location.hash = hash;
    await restoreFromHash();

    expect(built).toHaveLength(0);
    expect(errors).toHaveLength(0);
  });

  test('a routing failure surfaces to the user instead of being swallowed', async () => {
    globalThis.buildAndDisplay = async () => { throw new Error('OSRM unreachable'); };
    location.hash = '#s=62.1,25.7&d=62.2,25.8';
    await restoreFromHash();

    expect(errors).toEqual(['OSRM unreachable']);
  });

  // Stockholm sits west of FINLAND_BBOX.minLng (19.0). generateDestination
  // never produces this — resolveStart rejects it first — but a shared link
  // used to skip that gate and send the coords to OSRM-foot (Finland only).
  test('a start outside Finland is a user-facing error and does not route', async () => {
    location.hash = '#s=59.3293,18.0686&d=62.200000,25.800000';
    await restoreFromHash();

    expect(built).toHaveLength(0);
    expect(errors).toEqual([
      'Wander only routes within Finland — pick a starting location inside the country.',
    ]);
    expect(document.getElementById('location').value).toBe('');
  });

  test('a dest outside Finland is a user-facing error and does not route', async () => {
    location.hash = '#s=62.100000,25.700000&d=59.3293,18.0686';
    await restoreFromHash();

    expect(built).toHaveLength(0);
    expect(errors).toEqual([
      'Wander only routes within Finland — pick a starting location inside the country.',
    ]);
  });
});

describe('encodeRouteHash', () => {
  test('returns undefined with no active session', () => {
    expect(encodeRouteHash()).toBeUndefined();
  });

  // 'round' is also what a link without a mode restores as, so only the one-way
  // case fails when the encoder loses the mode.
  test.each(['round', 'one-way'])('a %s route round-trips through restoreFromHash', async (tripMode) => {
    globalThis.getCurrentSession = () => ({ ...SESSION, tripMode });
    const hash = encodeRouteHash();
    expect(hash).toContain('n=Harju');

    location.hash = hash;
    await restoreFromHash();
    const [startLat, startLng, destLat, destLng, opts] = built[0];
    expect([startLat, startLng, destLat, destLng]).toEqual([62.1, 25.7, 62.2, 25.8]);
    expect(opts.destName).toBe('Harju');
    expect(opts.tripMode).toBe(tripMode);
  });

  test('a destination without a name is shared without one, not as "null"', () => {
    globalThis.getCurrentSession = () => ({ ...SESSION, destName: null });
    expect(new URLSearchParams(encodeRouteHash().slice(1)).has('n')).toBe(false);
  });
});

describe('copyRouteLink', () => {
  test('copies a link without the backup username in the page path', async () => {
    history.replaceState(null, '', '/wander/rugged-pine-42');
    globalThis.getCurrentSession = () => SESSION;
    const hash = encodeRouteHash();
    const writeText = vi.fn(() => Promise.resolve());
    stubClipboard(writeText);

    copyRouteLink();

    expect(writeText).toHaveBeenCalledWith(location.origin + '/wander/' + hash);
    await writeText.mock.results[0].value;
    expect(successes).toEqual(['Link copied to clipboard.']);
    expect(errors).toHaveLength(0);
  });

  test('clipboard rejection toasts a copy-failed error', async () => {
    globalThis.getCurrentSession = () => SESSION;
    const writeText = vi.fn(() => Promise.reject(new Error('denied')));
    stubClipboard(writeText);

    copyRouteLink();
    await writeText.mock.results[0].value.catch(() => {});

    expect(errors).toEqual(['Failed to copy link.']);
    expect(successes).toHaveLength(0);
  });

  test('no-ops when encodeRouteHash has nothing to share', () => {
    const writeText = vi.fn();
    stubClipboard(writeText);

    copyRouteLink();

    expect(writeText).not.toHaveBeenCalled();
    expect(successes).toHaveLength(0);
    expect(errors).toHaveLength(0);
  });
});
