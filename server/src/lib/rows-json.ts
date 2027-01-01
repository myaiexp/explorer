// Writes query rows as a JSON array, copying columns that are already JSON text.

// jsonKeys names the columns selected as `jsonb::text`. They go in verbatim (SQL NULL
// as null): parsed, a stored value can take over ten times its text size.
export function rowsJson(
  rows: ReadonlyArray<Record<string, unknown>>,
  jsonKeys: readonly string[] = [],
): string {
  const rowJson = (row: Record<string, unknown>) =>
    Object.entries(row)
      .map(([key, value]) =>
        `${JSON.stringify(key)}:${jsonKeys.includes(key) ? (value ?? 'null') : JSON.stringify(value)}`)
      .join(',');
  return `[${rows.map((row) => `{${rowJson(row)}}`).join(',')}]`;
}
