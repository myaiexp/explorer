// Read untyped JSON body values — shared by every POST body parser.

// A finite number, sent as a number or a numeric string. Anything else (null,
// object, boolean, blank string, '60abc') is undefined.
export function numberField(v: unknown): number | undefined {
    if (typeof v === 'number') return Number.isFinite(v) ? v : undefined;
    if (typeof v === 'string' && v.trim() !== '') {
        const n = Number(v);
        return Number.isFinite(n) ? n : undefined;
    }
    return undefined;
}

export function asObject(body: unknown): Record<string, unknown> | null {
    if (body == null || typeof body !== 'object' || Array.isArray(body)) return null;
    return body as Record<string, unknown>;
}
