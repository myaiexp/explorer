// @vitest-environment jsdom
/**
 * Tests for the file-download wiring — export.js triggerDownload and the
 * visits-io.js exportVisits that now reuses it (audit: DRY, blob-download
 * single-sourced). Both are non-module browser scripts; helpers/load.js
 * evaluates them (plus visits-io's visit-shape dependency) in the jsdom realm.
 * jsdom lacks URL.createObjectURL and <a>.click, so we stub both: the former
 * captures the Blob (the file's contents), the latter the resolved filename.
 * storage.js and session.js are real too, so the backup round trip runs from a
 * recorded walk's own shape to the row that import stores.
 */
import { describe, test, expect, beforeEach, vi } from 'vitest';
import { loadScripts } from './helpers/load.js';
import { installToastStubs } from './helpers/toast-stubs.js';

// index.html's order.
loadScripts('storage', 'session', 'export', 'visits-io');

let lastDownload;
let lastBlob;

beforeEach(() => {
    lastDownload = null;
    lastBlob = null;
    localStorage.clear();
    vi.restoreAllMocks();
    URL.createObjectURL = vi.fn((blob) => {
        lastBlob = blob;
        return 'blob:stub';
    });
    URL.revokeObjectURL = vi.fn();
    // Capture the <a download> the triggerDownload path clicks, without navigating.
    const realCreate = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation((tag) => {
        const el = realCreate(tag);
        if (tag === 'a') el.click = () => { lastDownload = el.download; };
        return el;
    });
});

describe('triggerDownload filename resolution', () => {
    test('sanitizes name → <slug>.<ext> when no explicit filename', () => {
        globalThis.triggerDownload('data', 'Wander Route!!', 'gpx', 'application/gpx+xml');
        expect(lastDownload).toBe('wander-route.gpx');
    });

    test('empty/garbage name falls back to route.<ext>', () => {
        globalThis.triggerDownload('data', '@@@', 'fit', 'application/vnd.ant.fit');
        expect(lastDownload).toBe('route.fit');
    });

    test('explicit filename is used verbatim (bypasses the sanitizer)', () => {
        globalThis.triggerDownload('data', 'ignored', 'json', 'application/json', 'walks-2026-07-18.json');
        expect(lastDownload).toBe('walks-2026-07-18.json');
    });
});

describe('exportVisits', () => {
    // A recorded walk, built by the same snapshotSession recordVisit uses, with every
    // field set so one that export or import drops shows up as a difference.
    const walk = (over = {}) => snapshotSession({
        startLat: 62.24, startLng: 25.75, startLabel: 'Jyväskylä',
        destLat: 62.28, destLng: 25.8, destName: 'Harju "näkötorni"',
        tripMode: 'round', distance: 4.2,
        routeCoords: [[62.24, 25.75], [62.26, 25.77], [62.28, 25.8]],
        routeDistance: 4200, routeDuration: 3000,
        returnRouteCoords: [[62.28, 25.8], [62.25, 25.79], [62.24, 25.75]],
        returnRouteDistance: 4350, returnRouteDuration: 3100,
        ...over,
    }, { poiCategory: 'viewpoint' });

    test('downloads a date-stamped JSON file', () => {
        writeStoredArray(VISITS_KEY, [walk()]);
        globalThis.exportVisits();
        expect(lastDownload).toMatch(/^walks-\d{4}-\d{2}-\d{2}\.json$/);
        expect(lastBlob.type).toBe('application/json');
    });

    test('the file holds every stored visit, unchanged and in order', async () => {
        const oneWay = walk({
            destName: 'Park', tripMode: 'one-way',
            returnRouteCoords: null, returnRouteDistance: null, returnRouteDuration: null,
        });
        const visits = [walk(), oneWay, walk({ returnRouteCoords: null })];
        writeStoredArray(VISITS_KEY, visits);
        globalThis.exportVisits();
        expect(JSON.parse(await lastBlob.text())).toEqual(visits);
    });

    test('importing the exported file into empty storage restores the same rows', async () => {
        const visits = [walk(), walk({ destName: 'Park' })];
        writeStoredArray(VISITS_KEY, visits);
        globalThis.exportVisits();
        localStorage.clear();
        globalThis.WanderSync = { mutate: vi.fn() };
        installToastStubs();
        for (const name of ['maybeRequestConsent', 'updateVisitedCounter',
            'renderVisitedLayer']) globalThis[name] = vi.fn();

        const result = applyImportedVisits(JSON.parse(await lastBlob.text()));

        expect(result).toEqual({ added: 2, skipped: 0 });
        expect(getVisits()).toEqual(visits);
    });

    test('shows an error and downloads nothing when there are no visits', () => {
        const { errors } = installToastStubs();
        globalThis.exportVisits();
        expect(errors).toHaveLength(1);
        expect(lastDownload).toBeNull();
        expect(lastBlob).toBeNull();
    });
});
