/** A minimal visit row that both visit-shape.js and the API validators accept. */

export const NOW = '1999-01-01T00:00:00.000Z';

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
