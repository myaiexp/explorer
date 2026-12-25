// Which start-anchored areas Overpass recently could not answer in one response, so a
// re-roll does not download the same oversized answer again before falling back.

// An hour outlasts a round of re-rolls. A mark set by a slow moment on Overpass, not
// by the area's size, costs only narrower cache entries until it expires.
const REMEMBER_MS = 60 * 60_000;

const markedUntil = new Map<string, number>();

export function markTooBig(key: string): void {
    const now = Date.now();
    for (const [k, until] of markedUntil) if (until <= now) markedUntil.delete(k);
    markedUntil.set(key, now + REMEMBER_MS);
}

export function isKnownTooBig(key: string): boolean {
    return (markedUntil.get(key) ?? 0) > Date.now();
}
