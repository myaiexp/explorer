// The log lines and JSON response every Overpass-backed route emits for a lookup.

import type { Context } from 'hono';
import { cacheSize, overpassMsOf, type AnchoredLookupResult, type LookupResult } from '../cache.js';
import { log, type Fields } from '../log.js';
import { ClientShareError } from '../overpass-limit.js';

// Never at full precision — a start is usually the walker's home, and these
// lines land in the service log.
export function logStart(start: { startLat: number; startLng: number }): string {
    return `${start.startLat.toFixed(3)},${start.startLng.toFixed(3)}`;
}

export type LookupResponse = {
    event: string;                          // failures log `${event}_failed` or `_refused`
    pointsKey: 'junctions' | 'candidates';  // the response field holding the points
    logFields: Fields;                      // context for the INFO and the ERROR line
};

// `total` is on anchored results only, and overpass_ms on anything but a cache
// hit; an undefined field is left out of both the log line and the JSON.
//
// Hit or miss goes to the log and never into the JSON: this API is public and
// the cache is keyed by walkers' starts, so a `hit` would tell any caller that
// someone recently looked up walks from there.
export async function respondLookup(
    c: Context,
    lookup: () => Promise<LookupResult | AnchoredLookupResult>,
    { event, pointsKey, logFields }: LookupResponse,
) {
    try {
        const result = await lookup();
        const count = result.points.length;
        const total = 'total' in result ? result.total : undefined;
        log('INFO', {
            event, ...logFields, cache: result.cache, count, total,
            overpass_ms: overpassMsOf(result), entries: cacheSize(),
        });
        return c.json({ count, total, [pointsKey]: result.points });
    } catch (e) {
        const err = e as Error;
        if (e instanceof ClientShareError) {
            log('WARN', { event: `${event}_refused`, ...logFields, err: err.message });
            return c.json({ error: 'Too many lookups in progress. Please try again.' }, 429);
        }
        log('ERROR', { event: `${event}_failed`, ...logFields, err: err.message });
        return c.json({ error: 'POI search is busy. Please try again.' }, 502);
    }
}
