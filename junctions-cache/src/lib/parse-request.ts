// Parse and cap /junctions parameters: the bbox/exclude scope and the optional anchor.

import type { Bbox, ExcludePreset } from '../overpass.js';
import { asObject, numberField } from './json-fields.js';

export const MAX_AREA_DEG2 = 4;     // hard cap on bbox area to prevent abuse (~ 444km × 222km in Finland)
export const MAX_RADIUS_KM = 50;    // sanity cap on start-anchored radius

export type Anchor = { startLat: number; startLng: number; maxKm: number };

export type JunctionsScope = { bbox: Bbox; exclude: ExcludePreset; bboxLog: string };

export type ParseFailure = { ok: false; error: string };

export type ParsedScope = { ok: true; scope: JunctionsScope };
export type ParsedJunctionsBody = { ok: true; scope: JunctionsScope; anchor: Anchor | null };

// Absent on either transport: a missing or null JSON field, a missing query
// parameter, or an empty string.
function isAbsent(v: unknown): boolean {
    return v == null || v === '';
}

// The part GET and POST share. GET passes query strings, POST raw JSON values.
export function parseScope(q: { bbox?: unknown; exclude?: unknown }): ParsedScope | ParseFailure {
    if (typeof q.bbox !== 'string' || q.bbox === '') return { ok: false, error: 'missing bbox' };

    const exclude = isAbsent(q.exclude) ? 'default' : q.exclude;
    if (exclude !== 'default' && exclude !== 'winter') {
        return { ok: false, error: 'exclude must be "default" or "winter"' };
    }

    const parts = q.bbox.split(',').map(numberField);
    if (parts.length !== 4 || parts.some(n => n === undefined)) {
        return { ok: false, error: 'bbox must be minLat,minLng,maxLat,maxLng' };
    }
    const [minLat, minLng, maxLat, maxLng] = parts as [number, number, number, number];
    if (minLat < -90 || maxLat > 90 || minLng < -180 || maxLng > 180 || minLat >= maxLat || minLng >= maxLng) {
        return { ok: false, error: 'bbox out of range or inverted' };
    }
    if ((maxLat - minLat) * (maxLng - minLng) > MAX_AREA_DEG2) {
        return { ok: false, error: 'bbox too large' };
    }

    const bbox: Bbox = { minLat, minLng, maxLat, maxLng };
    // No finer than logStart: a caller may have padded the box around its start.
    const bboxLog = parts.map(n => n!.toFixed(3)).join(',');
    return { ok: true, scope: { bbox, exclude, bboxLog } };
}

// The caps every start-anchored endpoint applies; null when the anchor is inside them.
export function anchorRangeFailure({ startLat, startLng, maxKm }: Anchor): ParseFailure | null {
    if (startLat < -90 || startLat > 90 || startLng < -180 || startLng > 180) {
        return { ok: false, error: 'startLat/startLng out of range' };
    }
    if (maxKm <= 0 || maxKm > MAX_RADIUS_KM) {
        return { ok: false, error: `maxKm must be in (0, ${MAX_RADIUS_KM}]` };
    }
    return null;
}

// All-or-nothing: startLat, startLng and maxKm must be supplied together. A
// partial set is a malformed request — silently falling through to bbox mode
// would look like success while ignoring the intended anchoring.
function parseOptionalAnchor(o: Record<string, unknown>): { ok: true; anchor: Anchor | null } | ParseFailure {
    const names = ['startLat', 'startLng', 'maxKm'] as const;
    const missing = names.filter(name => isAbsent(o[name]));
    if (missing.length === names.length) return { ok: true, anchor: null };
    if (missing.length > 0) {
        return {
            ok: false,
            error: `incomplete anchor: missing ${missing.join(', ')} (startLat, startLng, maxKm must be supplied together)`,
        };
    }

    const startLat = numberField(o.startLat);
    const startLng = numberField(o.startLng);
    const maxKm = numberField(o.maxKm);
    if (startLat === undefined || startLng === undefined || maxKm === undefined) {
        return { ok: false, error: 'invalid startLat/startLng/maxKm' };
    }
    const anchor = { startLat, startLng, maxKm };
    return anchorRangeFailure(anchor) ?? { ok: true, anchor };
}

export function parseJunctionsBody(body: unknown): ParsedJunctionsBody | ParseFailure {
    const o = asObject(body);
    if (!o) return { ok: false, error: 'body must be a JSON object' };

    const scope = parseScope(o);
    if (!scope.ok) return scope;
    const anchor = parseOptionalAnchor(o);
    if (!anchor.ok) return anchor;

    return { ok: true, scope: scope.scope, anchor: anchor.anchor };
}
