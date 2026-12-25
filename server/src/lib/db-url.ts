// Read and change the database name in a postgres URL.

// String-based so it can't throw on socket-style URLs
// (e.g. postgresql://user@/db?host=/var/run/postgresql) the way `new URL` does.
export function dbNameOf(url: string): string {
  const path = url
    .replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, '') // drop scheme://authority
    .replace(/[?#].*$/, ''); // drop query/fragment
  return path.replace(/^\/+/, '');
}

// Append `suffix` to the database name, once. A URL that names no database comes back
// unchanged, so callers check the name they end up with.
export function withDbSuffix(url: string, suffix: string): string {
  const name = dbNameOf(url);
  if (!name || name.endsWith(suffix)) return url;
  const cut = url.search(/[?#]/); // preserve any ?query when re-appending
  const path = cut === -1 ? url : url.slice(0, cut);
  const query = cut === -1 ? '' : url.slice(cut);
  return `${path}${suffix}${query}`;
}
