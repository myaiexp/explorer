/**
 * Tests for generate.js's surpriseMe — the form scramble and the generate it
 * starts.
 */

import { describe, test, expect, vi } from 'vitest';
import { 
  installGenerateSuite,
  saveSettingsCalls, displayRouteCalls, saveToHistoryCalls, inflight, resolveStart,
 } from './helpers/generate-suite.js';

installGenerateSuite();

describe('surpriseMe', () => {
  test('rejectIfBuilding runs before scrambling the form', () => {
    globalThis.rejectIfBuilding = () => true;
    document.getElementById('locationTypeSelect').value = 'park';
    document.getElementById('minDistance').value = '1';
    document.getElementById('maxDistance').value = '5.2';
    document.getElementById('spreadSlider').value = '50';

    globalThis.surpriseMe();

    expect(document.getElementById('locationTypeSelect').value).toBe('park');
    expect(document.getElementById('minDistance').value).toBe('1');
    expect(document.getElementById('maxDistance').value).toBe('5.2');
    expect(document.getElementById('spreadSlider').value).toBe('50');
    expect(saveSettingsCalls).toBe(0);
    expect(inflight).toBeUndefined();
    expect(resolveStart).not.toHaveBeenCalled();
  });

  // The scrambled max km is a budget edit the minutes field must follow;
  // time-budget.js only hears about it through the input event.
  test('announces the new max distance with an input event', () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const seen = [];
    const max = document.getElementById('maxDistance');
    max.addEventListener('input', () => seen.push(max.value));

    globalThis.surpriseMe();

    expect(seen).toEqual(['1']);
    Math.random.mockRestore();
  });

  test('scrambles type / distance / spread, saves settings, then generates', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);

    globalThis.surpriseMe();
    await inflight;

    // random=0 → choices[0] = 'any_poi'; min=0; max=1; spread=0
    expect(document.getElementById('locationTypeSelect').value).toBe('any_poi');
    expect(document.getElementById('minDistance').value).toBe('0');
    expect(document.getElementById('maxDistance').value).toBe('1');
    expect(document.getElementById('spreadSlider').value).toBe('0');
    expect(saveSettingsCalls).toBe(1);
    expect(resolveStart).toHaveBeenCalledOnce();
    expect(displayRouteCalls).toHaveLength(1);
    expect(saveToHistoryCalls).toHaveLength(1);

    Math.random.mockRestore();
  });
});
