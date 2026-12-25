// Cache-key derivation and the lookup protocol (hit / inflight-join / fetch)
// over cache-store.ts. Inflight dedup via a parallel Map<key, Promise> so
// concurrent identical requests share work.
//
// Keys are namespaced by query kind, because different queries over the same
// bbox return different things — roads and junctions share an `exclude` preset
// but run different queries, so a shared key would serve junction points as road candidates:
//   start-anchored:  "s|lat,lng|maxKm|exclude"
//   one bbox alone:  "c|minLat,minLng,maxLat,maxLng|exclude"
// The second serves GET, bbox-only POST, and an anchored POST whose bbox leaves
// the budget box; anchored clients POST startLat/startLng/maxKm in the JSON body.
//
// A query holds no more precision than its key. Keys reach the snapshot on disk,
// and queries reach a third party while the local Overpass is down.

import type { Anchor } from './lib/parse-request.js';
import type { Bbox, ExcludePreset } from './overpass.js';
import { fetchJunctionsFromOverpass, OverpassIncompleteError } from './overpass.js';
import { BodyTooLargeError } from './lib/read-capped.js';
import { log } from './log.js';
import { runWithOverpassSlot } from './overpass-limit.js';
import { isKnownTooBig, markTooBig } from './too-big.js';
import { readFresh, setEntry, prune, bumpAndSave, type CachedPoint } from './cache-store.js';

// Re-exported so cache.js stays the module's public face for consumers that
// only need to boot the store or report its size (index.ts, routes/respond.ts).
export { loadCache, cacheSize } from './cache-store.js';
export type { CachedPoint, Entry } from './cache-store.js';

const START_QUANTIZE_DECIMALS = 3;  // ~111m — coarse enough to merge nearby starts
// The furthest that rounding moves a coordinate, in degrees.
const START_ROUNDING_DEG = 0.5 / 10 ** START_QUANTIZE_DECIMALS;

const inflight = new Map<string, Promise<CachedPoint[]>>();

// Anchored key fragment shared by every start-anchored query kind. The caller
// supplies the kind prefix and the query-specific discriminator (exclude preset,
// POI types key) so two kinds can never collide on one entry.
export function anchoredKey(kind: string, anchor: Anchor, discriminator: string): string {
    const lat = anchor.startLat.toFixed(START_QUANTIZE_DECIMALS);
    const lng = anchor.startLng.toFixed(START_QUANTIZE_DECIMALS);
    // Bucket maxKm to whole km — small variations shouldn't fragment the cache.
    const km = Math.ceil(anchor.maxKm);
    return `${kind}|${lat},${lng}|${km}|${discriminator}`;
}

function startKeyFor(anchor: Anchor, exclude: ExcludePreset): string {
    return anchoredKey('s', anchor, exclude);
}

// Wide bbox that covers every possible destination within maxKm of start.
//
// Built from the start as the key rounds it, then padded by what the rounding may
// have moved it. Rounding the edges of a box around the exact start would not do:
// opposite edges each narrow the start down, and together they can place it to
// within metres.
export function wideBboxFromStart(anchor: Anchor): Bbox {
    const lat = Number(anchor.startLat.toFixed(START_QUANTIZE_DECIMALS));
    const lng = Number(anchor.startLng.toFixed(START_QUANTIZE_DECIMALS));
    const km = Math.ceil(anchor.maxKm);
    // Longitude degrees are shortest at the start's most poleward possible latitude.
    const polewardLat = Math.abs(lat) + START_ROUNDING_DEG;
    const latPad = km / 111 + START_ROUNDING_DEG;
    const lngPad = km / (111 * Math.max(0.05, Math.cos(polewardLat * Math.PI / 180))) + START_ROUNDING_DEG;
    return {
        minLat: Math.max(-90, lat - latPad),
        minLng: Math.max(-180, lng - lngPad),
        maxLat: Math.min(90, lat + latPad),
        maxLng: Math.min(180, lng + lngPad)
    };
}

function containsBbox(outer: Bbox, inner: Bbox): boolean {
    return inner.minLat >= outer.minLat && inner.maxLat <= outer.maxLat
        && inner.minLng >= outer.minLng && inner.maxLng <= outer.maxLng;
}

// Rounded outward, so the result always covers `bbox`. The precision is the start
// key's: a corridor's edges are the start plus a computable pad.
function coarsenOutward(bbox: Bbox): Bbox {
    const scale = 10 ** START_QUANTIZE_DECIMALS;
    return {
        minLat: Math.floor(bbox.minLat * scale) / scale,
        minLng: Math.floor(bbox.minLng * scale) / scale,
        maxLat: Math.ceil(bbox.maxLat * scale) / scale,
        maxLng: Math.ceil(bbox.maxLng * scale) / scale,
    };
}

function corridorKeyFor({ minLat, minLng, maxLat, maxLng }: Bbox, exclude: ExcludePreset): string {
    const edges = [minLat, minLng, maxLat, maxLng].map(n => n.toFixed(START_QUANTIZE_DECIMALS));
    return `c|${edges.join(',')}|${exclude}`;
}

function filterToBbox(points: CachedPoint[], bbox: Bbox): CachedPoint[] {
    const out: CachedPoint[] = [];
    for (const p of points) {
        if (p.lat >= bbox.minLat && p.lat <= bbox.maxLat
            && p.lng >= bbox.minLng && p.lng <= bbox.maxLng) {
            out.push(p);
        }
    }
    return out;
}

// `points` holds whatever the key's query kind caches: junctions, POIs or road
// centroids. lookupOrFetch is the one place it meets the persisted
// Entry.junctions name.
export type LookupResult =
    | { cache: 'hit'; points: CachedPoint[] }
    | { cache: 'miss' | 'coalesced'; points: CachedPoint[]; overpassMs: number };

export type AnchoredLookupResult = LookupResult & { total: number };

// overpassMs is on every live Overpass wait — originator (`miss`) and
// inflight-join (`coalesced`). Instant in-memory hits omit it.
export function overpassMsOf(result: LookupResult): number | undefined {
    return result.cache === 'hit' ? undefined : result.overpassMs;
}

// Shared hit / inflight-join / Overpass-miss protocol. Key derivation and the
// result projection (identity vs filterToBbox) stay in the wrappers so a TTL,
// inflight, or persist fix cannot fork between bbox and anchored modes.
// `client` is the clientNetwork() key a miss is charged to; hits and
// inflight joins cost Overpass nothing, so they are never charged.
export async function lookupOrFetch(
    client: string,
    key: string,
    fetchFn: () => Promise<CachedPoint[]>,
): Promise<LookupResult> {
    const cached = readFresh(key);
    if (cached) return { cache: 'hit', points: cached.junctions };

    const existing = inflight.get(key);
    if (existing) {
        const t0 = Date.now();
        const points = await existing;
        return { cache: 'coalesced', points, overpassMs: Date.now() - t0 };
    }

    // t0 spans any throttle-queue wait too, so overpassMs reflects total miss
    // latency under contention (it equals raw fetch time when slots are free).
    const t0 = Date.now();
    const promise = runWithOverpassSlot(client, fetchFn);
    inflight.set(key, promise);
    try {
        const points = await promise;
        const overpassMs = Date.now() - t0;
        setEntry(key, { junctions: points, cachedAt: Date.now() });
        prune(Date.now());
        bumpAndSave();
        return { cache: 'miss', points, overpassMs };
    } finally {
        inflight.delete(key);
    }
}

// `requested` fetched on its own, rounded outward. The points are the whole
// rounded box's, so callers filter them.
function lookupBbox(client: string, requested: Bbox, exclude: ExcludePreset): Promise<LookupResult> {
    const corridor = coarsenOutward(requested);
    return lookupOrFetch(
        client,
        corridorKeyFor(corridor, exclude),
        () => fetchJunctionsFromOverpass(corridor, exclude)
    );
}

export async function getJunctions(client: string, bbox: Bbox, exclude: ExcludePreset): Promise<LookupResult> {
    const result = await lookupBbox(client, bbox, exclude);
    return { ...result, points: filterToBbox(result.points, bbox) };
}

// The area holds more roads than one Overpass answer may carry. Asking for the
// same area again fails the same way.
function isAreaTooBig(e: unknown): boolean {
    return e instanceof BodyTooLargeError || e instanceof OverpassIncompleteError;
}

// Junctions inside `requested`, for a walk of at most maxKm from start. Normally
// answered from one wide fetch cached by (start, maxKm, exclude), so re-rolls hit
// it whatever their destination.
//
// Two cases fetch `requested`, the walk's corridor, on its own. One is a corridor
// that leaves the wide box: widening the box to reach it would grow the area with the
// square of the distance. The other is a wide box too big for one answer, which in
// central Helsinki starts a little past 10 km. A corridor outside the budget that is
// itself too big gets the roads inside the budget, which leaves its far end empty but
// still snaps the near vias.
export async function getJunctionsAnchored(
    client: string,
    anchor: Anchor,
    exclude: ExcludePreset,
    requested: Bbox
): Promise<AnchoredLookupResult> {
    const wide = wideBboxFromStart(anchor);
    const wideKey = startKeyFor(anchor, exclude);
    const lookups = {
        budget: () => lookupOrFetch(client, wideKey, () => fetchJunctionsFromOverpass(wide, exclude)),
        corridor: () => lookupBbox(client, requested, exclude),
    };

    let order: Array<keyof typeof lookups> = ['corridor'];
    if (!isKnownTooBig(wideKey)) {
        order = containsBbox(wide, requested) ? ['budget', 'corridor'] : ['corridor', 'budget'];
    }

    let tooBig: unknown;
    for (const area of order) {
        try {
            const result = await lookups[area]();
            return { ...result, points: filterToBbox(result.points, requested), total: result.points.length };
        } catch (e) {
            if (!isAreaTooBig(e)) throw e;
            if (area === 'budget') markTooBig(wideKey);
            log('WARN', { event: 'area_too_big', area, maxKm: anchor.maxKm, exclude, err: (e as Error).message });
            tooBig = e;
        }
    }
    throw tooBig;
}
