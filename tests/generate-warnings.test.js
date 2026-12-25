/**
 * Tests for what generate.js warns about a built result: water-locked areas,
 * overlapping loops and the straight-line placeholder.
 */

import { describe, test, expect } from 'vitest';
import { 
  installGenerateSuite, generate, DEST, OUTBOUND, RETURN,
  warnings, saveToHistoryCalls, screenCandidatePool, buildRouteForDestination,
 } from './helpers/generate-suite.js';

installGenerateSuite();

describe('waterLocked / overlap warnings', () => {
  test('waterLocked warns and skips the overlap warning even when overlap is bad', async () => {
    screenCandidatePool.mockResolvedValue({
      candidatePool: [DEST], dest: DEST, destName: 'Park', waterLocked: true,
    });
    buildRouteForDestination.mockResolvedValue({
      dest: DEST, destName: 'Park',
      outbound: OUTBOUND, return: RETURN,
      overlap: 0.9,
    });

    await generate();

    expect(warnings).toEqual([
      'This area is mostly water — try a different start or larger radius.',
    ]);
    expect(saveToHistoryCalls).toHaveLength(1);
  });

  test('overlap at the bad threshold warns when not water-locked', async () => {
    buildRouteForDestination.mockResolvedValue({
      dest: DEST, destName: 'Park',
      outbound: OUTBOUND, return: RETURN,
      overlap: 0.4,
    });

    await generate();

    expect(warnings).toEqual([
      'This area has limited routing options — the loop overlaps significantly.',
    ]);
  });

  test('overlap just under the threshold does not warn', async () => {
    buildRouteForDestination.mockResolvedValue({
      dest: DEST, destName: 'Park',
      outbound: OUTBOUND, return: RETURN,
      overlap: 0.399,
    });

    await generate();

    expect(warnings).toHaveLength(0);
  });

  test('null overlap (one-way / degraded round trip) does not warn', async () => {
    buildRouteForDestination.mockResolvedValue({
      dest: DEST, destName: 'Park',
      outbound: OUTBOUND, return: null,
      overlap: null,
    });

    await generate();

    expect(warnings).toHaveLength(0);
  });
});

describe('straight-line placeholder is announced', () => {
  test('warns that the dashed line is not a walking route', async () => {
    buildRouteForDestination.mockResolvedValue({
      dest: DEST, destName: 'Park',
      outbound: undefined, return: undefined,
      overlap: null,
    });

    await generate();

    expect(warnings.some((w) => /straight[- ]line/i.test(w))).toBe(true);
  });

  test('treats empty coords as no route, same as undefined legs', async () => {
    buildRouteForDestination.mockResolvedValue({
      dest: DEST, destName: 'Park',
      outbound: { coords: [], distance: 0, duration: 0 }, return: null,
      overlap: null,
    });

    await generate();

    expect(warnings.some((w) => /straight[- ]line/i.test(w))).toBe(true);
  });

  test('stays quiet about straight lines when a real route was built', async () => {
    await generate();

    expect(warnings.filter((w) => /straight[- ]line/i.test(w))).toHaveLength(0);
  });
});
