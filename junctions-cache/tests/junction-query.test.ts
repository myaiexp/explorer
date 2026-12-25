// @vitest-environment node
// What the junction query asks Overpass to send. The answer is capped at
// OVERPASS_MAX_BYTES, so every field nobody reads shortens the walks a city can have.

import { afterEach, describe, expect, test, vi } from 'vitest';
import { fetchJunctionsFromOverpass } from '../src/overpass.js';

const BBOX = { minLat: 60, minLng: 24, maxLat: 60.1, maxLng: 24.2 };

afterEach(() => { vi.unstubAllGlobals(); });

async function lookup(elements: object[]) {
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => new Response(JSON.stringify({ elements })));
    vi.stubGlobal('fetch', fetch);
    const points = await fetchJunctionsFromOverpass(BBOX, 'default');
    const query = new URLSearchParams(String(fetch.mock.calls[0]![1].body)).get('data')!;
    return { points, query };
}

describe('the junction query', () => {
    test('asks for the roads without tags, and only for nodes that two ways share', async () => {
        const { query } = await lookup([]);
        expect(query).toContain('](60,24,60.1,24.2);');
        expect(query.split(';\n').slice(-3)).toEqual(['out skel', 'node(w)(way_cnt:2-)', 'out skel qt;']);
    });

    // way_cnt counts every way in OSM, a building or an excluded road included.
    test('a node sent because of a way outside the preset is still not a junction', async () => {
        const { points } = await lookup([
            { type: 'way', id: 1, nodes: [10, 11, 12] },
            { type: 'way', id: 2, nodes: [12, 13] },
            { type: 'node', id: 11, lat: 60.01, lon: 24.01 },
            { type: 'node', id: 12, lat: 60.02, lon: 24.02 },
        ]);
        expect(points).toEqual([{ lat: 60.02, lng: 24.02 }]);
    });
});
