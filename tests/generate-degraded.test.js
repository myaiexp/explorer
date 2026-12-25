/**
 * Tests for generate.js while the self-hosted OSRM is unreachable: the degraded
 * flag it threads down and the public-backup warning.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { loadScripts } from './helpers/load.js';
import { routeBuildOptions, installRouteOptionsStub } from './helpers/route-options-stub.js';
import { 
  installGenerateSuite, generate, DEST, OUTBOUND, RETURN,
  warnings, screenCandidatePool, buildRouteForDestination,
 } from './helpers/generate-suite.js';

installGenerateSuite();

describe('degraded routing (self-hosted OSRM unreachable)', () => {
  const degradedOptions = () => installRouteOptionsStub({ maxKm: 5.2, degraded: true });

  test('threads degraded into the route build', async () => {
    degradedOptions();

    await generate();

    expect(buildRouteForDestination.mock.calls[0][2].degraded).toBe(true);
  });

  test('warns that routing is on the public backup', async () => {
    degradedOptions();

    await generate();

    expect(warnings.some((w) => /public/i.test(w))).toBe(true);
  });

  test('warns only once per page load, not once per generate', async () => {
    degradedOptions();

    await generate();
    await generate();

    expect(warnings.filter((w) => /public/i.test(w))).toHaveLength(1);
  });

  test('says nothing about a backup while self-hosted is healthy', async () => {
    await generate();

    expect(warnings.filter((w) => /public/i.test(w))).toHaveLength(0);
  });

  // The page has one #notification element. toast.js joins toasts shown in the
  // same task and lets one from a later task replace the text, so these load the
  // real toast.js and read what is left on screen.
  describe('when the same build has a warning of its own', () => {
    const shown = () => document.getElementById('notification').textContent;

    const waterLocked = () => screenCandidatePool.mockResolvedValue({
      candidatePool: [DEST], dest: DEST, destName: 'Park', waterLocked: true,
    });
    const noRoute = () => buildRouteForDestination.mockResolvedValue({
      dest: DEST, destName: 'Park', outbound: undefined, return: undefined, overlap: null,
    });
    const badOverlap = () => buildRouteForDestination.mockResolvedValue({
      dest: DEST, destName: 'Park', outbound: OUTBOUND, return: RETURN, overlap: 0.9,
    });

    beforeEach(() => {
      vi.useFakeTimers();
      loadScripts('toast');
      degradedOptions();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    test.each([
      ['mostly water', waterLocked, /mostly water/],
      ['no route', noRoute, /straight-line distance/],
      ['bad overlap', badOverlap, /overlaps significantly/],
    ])('%s: the user sees both messages', async (_name, arrange, ownWarning) => {
      arrange();

      await generate();

      expect(shown()).toMatch(/public server/);
      expect(shown()).toMatch(ownWarning);
    });

    test('the next build shows only its own warning', async () => {
      noRoute();

      await generate();
      await generate();

      expect(shown()).toBe(
        'No walking route could be built — the dashed line is straight-line distance, not a route.',
      );
    });
  });
});

describe('the build that discovers the outage', () => {
  test('warns even though it started before the latch tripped', async () => {
    // The first build after a page load reads degraded:false — the latch is
    // per-page-load module state and nothing has failed yet. Layer 1 then
    // falls back mid-flight, so the build IS degraded by the time it finishes.
    // It is also the slowest one (it pays the self-hosted timeout first), so
    // it is precisely the build that needs explaining.
    installRouteOptionsStub({ maxKm: 5.2, degraded: true })
      .mockImplementationOnce((tripMode) => routeBuildOptions(tripMode, { maxKm: 5.2 }));

    await generate();

    expect(warnings.some((w) => /public/i.test(w))).toBe(true);
  });

  test('passes degraded: false to that first build, as read before the latch tripped', async () => {
    installRouteOptionsStub({ maxKm: 5.2, degraded: true })
      .mockImplementationOnce((tripMode) => routeBuildOptions(tripMode, { maxKm: 5.2 }));

    await generate();

    // Pipeline reduction is decided up front and must not be retro-applied.
    expect(buildRouteForDestination.mock.calls[0][2].degraded).toBe(false);
  });
});
