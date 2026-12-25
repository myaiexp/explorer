// Overpass element builders and request anchors shared by pools-routes.test.ts and
// roads-route.test.ts.

import { type Mock } from 'vitest';
import type { OverpassElement } from '../../src/overpass.js';

// The Overpass query string the route built for its (single) outbound call.
export function firstQuery(queryMock: Mock): string {
    return queryMock.mock.calls[0]![0] as string;
}

export const START = { startLat: 60.2, startLng: 24.2 };
export const ANCHOR = { ...START, minKm: 1, maxKm: 5 };

// km north of the start — the annulus is measured from it.
export function northOf(km: number) {
    return { lat: START.startLat + km / 111, lng: START.startLng };
}
export function node(km: number, name?: string): OverpassElement {
    const p = northOf(km);
    return { type: 'node', id: Math.round(km * 1000), lat: p.lat, lon: p.lng, ...(name ? { tags: { name } } : {}) };
}
export function way(km: number): OverpassElement {
    const p = northOf(km);
    return { type: 'way', id: Math.round(km * 1000) + 1, center: { lat: p.lat, lon: p.lng } };
}
export function spread(
    count: number,
    minKm: number,
    maxKm: number,
    build: (km: number) => OverpassElement = node,
): OverpassElement[] {
    const step = (maxKm - minKm) / (count + 1);
    return Array.from({ length: count }, (_, i) => build(minKm + step * (i + 1)));
}
