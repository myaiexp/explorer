/**
 * Tests for visited.js — updateVisitedCounter and toggleVisitedLayer.
 */

import { describe, test, expect } from 'vitest';
import { installVisitedSuite } from './helpers/visited-suite.js';

installVisitedSuite();

function drawableVisit(id) {
  return { id, startLat: 62.1, startLng: 25.7, destLat: 62.2, destLng: 25.8 };
}

describe('updateVisitedCounter', () => {
  const counterText = () => document.getElementById('visitedCount').textContent;
  const exploredEl = () => document.getElementById('exploredCount');

  test('singular: exactly one visit reads "1 place explored"', () => {
    localStorage.setItem(VISITS_KEY, JSON.stringify([drawableVisit('a')]));
    updateVisitedCounter();
    expect(counterText()).toBe('1 visited');
    expect(exploredEl().textContent).toBe('1 place explored');
    expect(exploredEl().style.display).toBe('block');
  });

  test('plural: two or more visits read "N places explored"', () => {
    localStorage.setItem(VISITS_KEY, JSON.stringify([drawableVisit('a'), drawableVisit('b')]));
    updateVisitedCounter();
    expect(counterText()).toBe('2 visited');
    expect(exploredEl().textContent).toBe('2 places explored');
    expect(exploredEl().style.display).toBe('block');
  });

  test('a stored row the map cannot draw is not counted', () => {
    // visitRenderParts rejects a row with no start/dest. The badge and
    // "N places explored" count the same rows the overlay can draw.
    localStorage.setItem(VISITS_KEY, JSON.stringify([
      drawableVisit('ok'),
      { id: 'legacy' },
    ]));
    updateVisitedCounter();
    expect(counterText()).toBe('1 visited');
    expect(exploredEl().textContent).toBe('1 place explored');
  });

  test('zero visits: counter still reads "0 visited" but the explored line is hidden', () => {
    updateVisitedCounter();
    expect(counterText()).toBe('0 visited');
    expect(exploredEl().style.display).toBe('none');
  });
});

describe('toggleVisitedLayer', () => {
  const btn = () => document.getElementById('toggleVisitedLayerBtn');

  test('first click hides the layer, the second shows it, the third hides it again', () => {
    toggleVisitedLayer();
    expect(map.removeLayer).toHaveBeenCalledOnce();
    expect(map.removeLayer).toHaveBeenCalledWith(visitedLayerGroup);
    expect(visitedLayerGroup.addTo).not.toHaveBeenCalled();
    expect(btn().textContent).toBe('Show visited routes');

    toggleVisitedLayer();
    expect(visitedLayerGroup.addTo).toHaveBeenCalledOnce();
    expect(visitedLayerGroup.addTo).toHaveBeenCalledWith(map);
    expect(btn().textContent).toBe('Hide visited routes');

    toggleVisitedLayer();
    expect(map.removeLayer).toHaveBeenCalledTimes(2);
    expect(btn().textContent).toBe('Show visited routes');
  });
});
