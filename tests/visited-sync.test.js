/**
 * Tests for visited.js — toggleVisited's record/undo state machine. The counter
 * and layer toggle are in visited-display.test.js.
 *
 * tests/mark-visited.test.js already pins the DERIVED half of this contract —
 * that the button label is read from session.visitId, never written directly.
 * This file pins the other half: the mutation path that sets/clears visitId
 * and keeps localStorage and the cloud outbox in lockstep.
 */

import { describe, test, expect } from 'vitest';
import {
  installVisitedSuite, VISITS_KEY, putCalls, deleteCalls, setWriteOk,
  syncBtnCalls, renderLayerCalls, consentCalls,
} from './helpers/visited-suite.js';

installVisitedSuite();

function storedVisits() {
  return JSON.parse(localStorage.getItem(VISITS_KEY) || '[]');
}

function baseSession(over = {}) {
  return {
    startLat: 62.1, startLng: 25.7, startLabel: 'Home',
    destLat: 62.2, destLng: 25.8, destName: 'Park',
    tripMode: 'round', distance: 3,
    // Measured end to end. toggleVisited refuses a session whose distance is
    // still a crow-flies stand-in (isMeasuredWalk).
    routeCoords: [[62.1, 25.7], [62.2, 25.8]],
    returnRouteCoords: [[62.2, 25.8], [62.1, 25.7]],
    ...over,
  };
}

describe('toggleVisited — record', () => {
  test('marking a session stores one visit and mirrors exactly one cloud put with the same id', () => {
    const session = setCurrentSession(baseSession());
    toggleVisited();

    const visits = storedVisits();
    expect(visits).toHaveLength(1);
    expect(putCalls).toHaveLength(1);
    expect(putCalls[0].section).toBe('visits');
    // The stored row, the mirrored put, and the live session must all agree on
    // one id — undoVisit (and the button label) keys off
    // session.visitId, so any drift here breaks undo silently.
    expect(putCalls[0].id).toBe(visits[0].id);
    expect(session.visitId).toBe(visits[0].id);
    expect(consentCalls).toBe(1);
  });

  test('poiCategory is grafted onto the stored row when present', () => {
    setCurrentSession(baseSession({ poiCategory: 'nature' }));
    toggleVisited();
    expect(storedVisits()[0].poiCategory).toBe('nature');
  });

  test('poiCategory defaults to null (never undefined) so it survives JSON serialization', () => {
    // The backup server's visits table has a poiCategory column; an `undefined`
    // field would be dropped by JSON.stringify inside syncedPut's outbox mirror,
    // silently desyncing the cloud row from the local one.
    setCurrentSession(baseSession());
    toggleVisited();
    const stored = storedVisits()[0];
    expect('poiCategory' in stored).toBe(true);
    expect(stored.poiCategory).toBeNull();
    expect(putCalls[0].data.poiCategory).toBeNull();
  });

  test('an unrouted session is not stored and not mirrored', () => {
    setCurrentSession(baseSession({ routeCoords: null, returnRouteCoords: null }));
    toggleVisited();
    expect(storedVisits()).toHaveLength(0);
    expect(putCalls).toHaveLength(0);
    expect(consentCalls).toBe(0);
  });

  test('a round trip with only the outbound routed is not stored', () => {
    setCurrentSession(baseSession({ returnRouteCoords: null }));
    toggleVisited();
    expect(storedVisits()).toHaveLength(0);
    expect(putCalls).toHaveLength(0);
  });

  test('a one-way with an outbound route is stored', () => {
    setCurrentSession(baseSession({ tripMode: 'one-way', returnRouteCoords: null }));
    toggleVisited();
    expect(storedVisits()).toHaveLength(1);
    expect(putCalls).toHaveLength(1);
  });

  test('never writes the button label directly — it delegates to syncMarkVisitedBtn', () => {
    // The label is DERIVED from session.visitId (pinned from the other side in
    // tests/mark-visited.test.js); toggleVisited must never set it imperatively.
    setCurrentSession(baseSession());
    toggleVisited();
    expect(syncBtnCalls).toBe(1);
  });
});

describe('toggleVisited — undo', () => {
  test('a second click deletes the row, mirrors a delete with the same id (as a string), and clears visitId', () => {
    const session = setCurrentSession(baseSession());
    toggleVisited();
    const visitId = session.visitId;
    expect(storedVisits()).toHaveLength(1);

    toggleVisited();

    expect(storedVisits()).toHaveLength(0);
    expect(session.visitId).toBeNull();
    // Full create/undo transition in order — the exact sequence the audit
    // flagged: a put followed by a delete carrying the same id.
    expect(putCalls).toHaveLength(1);
    expect(deleteCalls).toHaveLength(1);
    expect(deleteCalls[0]).toEqual({ section: 'visits', id: String(visitId) });
    expect(typeof deleteCalls[0].id).toBe('string');
  });

  test('undo removes only its own row, leaving other stored visits untouched', () => {
    const other = { id: 'other-visit', destName: 'Museum', tripMode: 'round' };
    localStorage.setItem(VISITS_KEY, JSON.stringify([other]));

    const session = setCurrentSession(baseSession());
    toggleVisited(); // create
    expect(storedVisits()).toHaveLength(2);

    toggleVisited(); // undo

    const stored = storedVisits();
    expect(stored).toHaveLength(1);
    expect(stored[0]).toEqual(other);
    expect(session.visitId).toBeNull();
  });

  test('undo works past a stored row that is not an object, and keeps it', () => {
    localStorage.setItem(VISITS_KEY, JSON.stringify([null]));
    const session = setCurrentSession(baseSession());
    toggleVisited();

    expect(() => toggleVisited()).not.toThrow();

    expect(storedVisits()).toEqual([null]);
    expect(session.visitId).toBeNull();
  });

  test('re-marking after undo creates a NEW id rather than resurrecting the old one', () => {
    const session = setCurrentSession(baseSession());
    toggleVisited(); // create #1
    const firstId = session.visitId;
    toggleVisited(); // undo #1

    toggleVisited(); // create #2
    const secondId = session.visitId;

    expect(secondId).not.toBe(firstId);
    expect(storedVisits()).toHaveLength(1);
    expect(storedVisits()[0].id).toBe(secondId);

    // create, undo, create → put, delete, put with distinct put ids.
    expect(putCalls.map((c) => c.id)).toEqual([firstId, secondId]);
    expect(deleteCalls.map((c) => c.id)).toEqual([String(firstId)]);
  });
});

describe('toggleVisited — no session', () => {
  test('no current session is a no-op: nothing stored, nothing mirrored', () => {
    setCurrentSession(null);
    toggleVisited();

    expect(storedVisits()).toHaveLength(0);
    expect(putCalls).toHaveLength(0);
    expect(deleteCalls).toHaveLength(0);
    expect(syncBtnCalls).toBe(0);
    expect(renderLayerCalls).toBe(0);
    expect(consentCalls).toBe(0);
  });
});

describe('toggleVisited — hard-quota write failure', () => {
  // syncedPut/syncedDelete return false when writeStoredArray cannot reclaim
  // quota. Session/UI must not advance past a write that never landed — otherwise
  // the visited button lies, the counter/layer disagree, and cloud may receive a
  // row the device never kept.
  test('a failed put does not stamp visitId, re-render, or request consent', () => {
    setWriteOk(false);
    const session = setCurrentSession(baseSession());
    toggleVisited();

    expect(session.visitId).toBeUndefined();
    expect(storedVisits()).toHaveLength(0);
    expect(putCalls).toHaveLength(0);
    expect(syncBtnCalls).toBe(0);
    expect(renderLayerCalls).toBe(0);
    expect(consentCalls).toBe(0);
  });

  test('a failed undo delete leaves visitId set and the row in storage', () => {
    const session = setCurrentSession(baseSession());
    toggleVisited(); // create succeeds
    const visitId = session.visitId;
    expect(storedVisits()).toHaveLength(1);
    putCalls.length = 0;
    setWriteOk(false);

    toggleVisited(); // undo fails

    expect(session.visitId).toBe(visitId);
    expect(storedVisits()).toHaveLength(1);
    expect(deleteCalls).toHaveLength(0);
    // No extra re-render beyond the successful create.
    expect(syncBtnCalls).toBe(1);
    expect(renderLayerCalls).toBe(1);
  });
});
