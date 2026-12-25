/**
 * The one valid visit row the frontend suites build on, accepted by both
 * visit-shape.js and the API validators. A suite that needs more (geometry, an
 * account's updatedAt) passes it as overrides rather than writing its own row.
 */

export const NOW = '1999-01-01T00:00:00.000Z';

/** Required fields only. */
export function baseRow(over = {}) {
    return {
        id: 'v1',
        date: '2026-07-01T08:30:00.000Z',
        startLat: 62.24,
        startLng: 25.75,
        destLat: 62.28,
        destLng: 25.8,
        distance: 4.2,
        ...over,
    };
}

/** baseRow plus the labels and trip mode a walk saved by the app carries. */
export function validRow(over = {}) {
    return baseRow({
        startLabel: 'Jyväskylä',
        destName: 'Harju',
        tripMode: 'round',
        ...over,
    });
}
