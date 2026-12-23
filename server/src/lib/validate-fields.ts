// Scalar field validators for cloud-backup rows. Size, row, and paging budgets
// live in limits.ts — this file is the shape checks (lengths, ids, dates,
// and text Postgres can store).

// TWIN: visit-shape.js (idOrNull / isoDateOrNull / stringOrNull caps / storableJson).
// tests/visit-shape-parity.test.js fails RED if these drift.
//
// Indexed/text-column length caps — generous for any real label/name, bounded so
// an authenticated client can't bloat indexes or rows with multi-MB strings.
export const MAX_LABEL_LEN = 500; // startLabel, poiCategory, tripMode, saved-location label/value
export const MAX_NAME_LEN = 2000; // destName (POI names are occasionally long)
export const MAX_DATE_LEN = 40; // ISO-8601 timestamps are ≤ ~29 chars

// Row ids become URL path segments (PUT /:username/<section>/:id) and PK
// columns. Mirror visit-shape.js idOrNull: RFC 3986 unreserved charset, 128-char
// cap, and reject dot-only segments ('.' / '..' survive percent-encoding and
// would be normalized away by the browser). The bound stops an authenticated
// client from persisting arbitrarily large or punctuation-heavy ids.
export const MAX_ID_LEN = 128;
export const SAFE_ID = /^[A-Za-z0-9._~-]+$/;

// An ISO-8601 date, optionally with a time and an offset. 'T' may be a space and
// the offset may be hours only, because that is how Postgres prints a timestamptz
// and the client sends those strings back. Year 0000 and offsets of 16 hours or
// more are left out because timestamptz refuses them.
export const ISO_DATE =
  /^((?!0000)\d{4})-(\d{2})-(\d{2})(?:[Tt ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:[Zz]|[+-](?:0\d|1[0-5])(?::?[0-5]\d)?)?)?$/;

// Days in a 1-based month. Day 0 of the following month is this month's last day.
function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

// True for a date the timestamptz column will store. Date.parse alone is not
// enough: V8 rolls 2026-02-30 over into March, and also reads comments and month
// names after the date. Postgres refuses all of those, which would surface as a
// 500, and the client's sync queue retries a 500 forever. Date.parse still checks
// the month and the time of day. Length-capped so neither check sees a huge blob.
export function isIsoDate(v: unknown): v is string {
  if (typeof v !== 'string' || v.length > MAX_DATE_LEN) return false;
  const m = ISO_DATE.exec(v);
  if (!m || Number.isNaN(Date.parse(v))) return false;
  return Number(m[3]) <= daysInMonth(Number(m[1]), Number(m[2]));
}

// A usable row id, or a 400 reason. Empty/non-string keeps the historical
// 'Missing required field: id' wording so PUT/import error bodies don't change
// for the cases they already rejected.
export function parseRowId(id: unknown): { error: string } | { id: string } {
  if (typeof id !== 'string' || !id) return { error: 'Missing required field: id' };
  if (id.length > MAX_ID_LEN) return { error: `id exceeds maximum length of ${MAX_ID_LEN}` };
  if (!SAFE_ID.test(id) || /^\.+$/.test(id)) return { error: 'id contains invalid characters' };
  return { id };
}

// True when v is a string longer than max. Non-strings are not "too long" — the
// caller separately decides whether a non-string is acceptable (→ null) or missing.
export function tooLong(v: unknown, max: number): boolean {
  return typeof v === 'string' && v.length > max;
}

// True for a string holding U+0000, which no Postgres text value can contain. The
// query would throw, and the client's sync queue retries the resulting 500 forever.
export function hasNul(v: unknown): boolean {
  return typeof v === 'string' && v.includes('\0');
}

// Why v cannot go in a text column, or null when it can. A non-string is fine here:
// the caller decides whether it is stored as null or missing.
export function textError(name: string, v: unknown, max: number): string | null {
  if (tooLong(v, max)) return `${name} exceeds maximum length of ${max}`;
  if (hasNul(v)) return `${name} contains a NUL character`;
  return null;
}

// jsonb also refuses half of a surrogate pair, which JSON.stringify writes as an
// escape. (In a text column the driver has already encoded it as U+FFFD.) With the
// u flag \p{Cs} matches only an unpaired surrogate.
const UNSTORABLE_IN_JSONB = /[\0\p{Cs}]/u;

// True when a string or key anywhere in v is one jsonb refuses. Recurses once per
// level, so check nestedDeeperThan first.
export function hasUnstorableJsonText(v: unknown): boolean {
  if (typeof v === 'string') return UNSTORABLE_IN_JSONB.test(v);
  if (typeof v !== 'object' || v === null) return false;
  if (Array.isArray(v)) return v.some(hasUnstorableJsonText);
  return Object.entries(v).some(
    ([key, child]) => UNSTORABLE_IN_JSONB.test(key) || hasUnstorableJsonText(child)
  );
}

// True when objects and arrays nest more than `max` levels in v, v itself being the
// first. Stops at the limit, so its own recursion is never deeper than max.
export function nestedDeeperThan(v: unknown, max: number): boolean {
  if (typeof v !== 'object' || v === null) return false;
  if (max === 0) return true;
  return Object.values(v).some((child) => nestedDeeperThan(child, max - 1));
}

// Serialized character length of a JSONB payload (0 for unserializable values like
// undefined). Used to cap the favorites payload size.
export function payloadLength(payload: unknown): number {
  const s = JSON.stringify(payload);
  return typeof s === 'string' ? s.length : 0;
}
