/**
 * Tests for history.js — what the recent-routes list shows right after a save or a
 * delete, and ageing off rows without an id. The cap, the rest of the cloud mirror
 * and row clicks are in history.test.js.
 */
import { describe, test, expect, beforeEach, vi } from 'vitest';
import { loadScripts } from './helpers/load.js';
import { storedSection } from './helpers/sync-readers.js';
import { installSyncedMirrorStubs } from './helpers/synced-mirror.js';

let setWriteOk;
let deleteCalls;

beforeEach(() => {
  localStorage.clear();
  document.body.innerHTML =
    '<div id="historySection"><ul id="historyList"></ul><button id="historyMoreBtn"></button></div>';
  globalThis.snapshotSession = (s) => ({ ...s });
  globalThis.restoreResult = () => {};
  globalThis.maybeRequestConsent = vi.fn();
  ({ setWriteOk, deleteCalls } = installSyncedMirrorStubs());
  loadScripts('storage', 'list-item', 'history');
});

const walk = (i) => ({
  id: 'h' + i, date: new Date(2026, 0, i).toISOString(), destName: 'Dest ' + i, destLat: 60, destLng: 25, distance: 1,
});
const listed = () => document.querySelectorAll('#historyList .history-item').length;
const moreBtn = () => document.getElementById('historyMoreBtn');

describe('after a save', () => {
  test('the walk is listed at once and cloud backup is offered', () => {
    window.saveToHistory(walk(1));
    expect(listed()).toBe(1);
    expect(document.getElementById('historySection').classList.contains('visible')).toBe(true);
    expect(globalThis.maybeRequestConsent).toHaveBeenCalledTimes(1);
  });

  test('that did not reach storage, nothing is listed or offered', () => {
    setWriteOk(false);
    window.saveToHistory(walk(1));
    expect(listed()).toBe(0);
    expect(globalThis.maybeRequestConsent).not.toHaveBeenCalled();
  });
});

test('a row shows its distance and short date, or the date alone when it has no distance', () => {
  const { distance, ...unmeasured } = walk(2);
  window.saveToHistory({ ...walk(1), distance: 4.26 });
  window.saveToHistory(unmeasured);

  const shortDate = (i) => new Date(walk(i).date).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  const metas = [...document.querySelectorAll('.history-item-meta')].map((el) => el.textContent);
  expect(metas).toEqual([shortDate(2), `4.3 km · ${shortDate(1)}`]);
});

test('ageing off stored rows without an id deletes only the ones the cloud can know', () => {
  const { id, ...idless } = walk(1);
  const newer = Array.from({ length: 19 }, (_, i) => walk(i + 3));
  localStorage.setItem(HISTORY_KEY, JSON.stringify([...newer, walk(2), idless, null]));
  vi.spyOn(console, 'warn').mockImplementation(() => {});

  window.saveToHistory(walk(30));

  expect(storedSection(HISTORY_KEY)).toHaveLength(20);
  expect(deleteCalls).toEqual([{ section: 'history', id: 'h2' }]);
  expect(globalThis.maybeRequestConsent).toHaveBeenCalledOnce();
});

test('the "more" button is there only while the list is longer than it shows', () => {
  [1, 2, 3].forEach((i) => window.saveToHistory(walk(i)));
  expect(moreBtn().style.display).toBe('none');

  window.saveToHistory(walk(4));
  expect(moreBtn().style.display).toBe('block');
  expect(moreBtn().textContent).toBe('Show 1 more');

  window.deleteHistoryEntry(storedSection(HISTORY_KEY)[0]);
  expect(moreBtn().style.display).toBe('none');
  expect(listed()).toBe(3);
});
