/**
 * What a cloud-backup test reads back: the requests sent and the synced values in
 * localStorage. Re-exported by sync-harness.js, where the cloud-backup suites
 * import from. The CRUD suites import storedSection from here instead: loading
 * sync-harness.js also loads scripts they stub or load themselves.
 */

/** The localStorage key every tab's flush worker reads its queue from. */
export const OUTBOX_KEY = 'walk_sync_outbox';

/** The Authorization header a request was sent with, or null. */
export function bearerOf(init) {
    return new Headers(init?.headers).get('Authorization');
}

/**
 * Every request made to the current global.fetch stub, oldest first, as
 * { method, path, bearer, body }: `path` is the URL as sent, `bearer` the whole
 * Authorization header or null, `body` parsed or undefined. `method` keeps only
 * that method's requests.
 */
export function sentRequests({ method } = {}) {
    return global.fetch.mock.calls
        .map(([url, init = {}]) => ({
            method: (init.method || 'GET').toUpperCase(),
            path: url,
            bearer: bearerOf(init),
            body: init.body === undefined ? undefined : JSON.parse(init.body),
        }))
        .filter((request) => method === undefined || request.method === method);
}

/** sentRequests as 'METHOD path' strings, spelled like mockFetch's route keys. */
export function sentRoutes(filter) {
    return sentRequests(filter).map(({ method, path }) => `${method} ${path}`);
}

/**
 * The rows stored under a section's localStorage key; [] when the key is absent.
 * Throws on corrupt JSON and returns a non-array as it is, where storage.js's
 * getters return [] and would hide a bad write from an assertion.
 * To assert that a key is absent, or byte-identical, use localStorage.getItem.
 */
export function storedSection(key) {
    return JSON.parse(localStorage.getItem(key) || '[]');
}

/** The stored consent record, or null when there is none. */
export function consentRecord() {
    return JSON.parse(localStorage.getItem('walk_cloud_backup'));
}

/** The queued mutations, oldest first; [] when nothing is stored. */
export function outbox() {
    return storedSection(OUTBOX_KEY);
}
