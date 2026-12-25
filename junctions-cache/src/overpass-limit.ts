// Global concurrency cap + bounded queue for outbound Overpass fetches, shared
// fairly between clients.
//
// The cache's in-flight dedup only collapses *identical* keys; a client that
// sends many DISTINCT bboxes triggers one live Overpass fetch each, so a burst
// of distinct misses can fan out into many parallel queries and get our shared
// public Overpass instance rate-limited or banned.
//
// The global cap is source-independent: it holds even when the per-IP HTTP
// limiter is evaded (spoofed X-Forwarded-For) or bypassed entirely (direct
// tailnet access that skips the nginx edge limiter). It bounds the load WE place
// on Overpass, which is the actual upstream we must protect.
//
// The per-client share protects clients from each other. A fetch can hold its
// slot through three slow attempts, and it keeps running after its client
// disconnects, so without a share one client could fill every place here while
// staying inside its request rate. Callers pass clientNetwork(), so neighbours in
// one IPv6 /48 count as one client.

const MAX_CONCURRENT = 2;   // Overpass public API allows ~2 slots; be a good citizen
const MAX_QUEUED = 24;      // backpressure cap — beyond this, fail fast (caller → 502)

// Queued + running fetches one client may have. The frontend sends its lookups
// one after another, so a browser normally has one; the rest is for lookups it
// timed out on that still run here, and for walkers behind one shared address.
export const MAX_PER_CLIENT = 4;

// This client is at MAX_PER_CLIENT. Its own class so the route can answer 429,
// which blames the client, where a full queue is a 502.
export class ClientShareError extends Error {
    constructor() {
        super('overpass throttle: client share used up');
        this.name = 'ClientShareError';
    }
}

type Waiter = { client: string; start: () => void };

// Clients holding a slot. A Set because a client never holds more than one: with
// two slots, a second would let one client's slow queries block everyone else.
const running = new Set<string>();
const waiters: Waiter[] = [];
// Queued + running fetches per client; a client with none has no entry.
const held = new Map<string, number>();

export function overpassInFlight(): number {
    return running.size;
}

export function overpassQueued(): number {
    return waiters.length;
}

function canRun(client: string): boolean {
    return running.size < MAX_CONCURRENT && !running.has(client);
}

// Hand free slots to the longest-waiting clients that hold none. The slot is
// taken here, not when the waiter resumes, so no new arrival can take it first.
function startWaiters(): void {
    for (;;) {
        const i = waiters.findIndex(w => canRun(w.client));
        if (i === -1) return;
        const [next] = waiters.splice(i, 1);
        running.add(next!.client);
        next!.start();
    }
}

// Run `fn` for `client` under the global Overpass concurrency cap, waiting for a
// slot when none is free or the client already holds one. Throws instead of
// waiting when the client's share is used up (ClientShareError) or the queue is
// full, which the route surfaces as the standard "busy" 502.
export async function runWithOverpassSlot<T>(client: string, fn: () => Promise<T>): Promise<T> {
    const mine = held.get(client) ?? 0;
    if (mine >= MAX_PER_CLIENT) throw new ClientShareError();
    const runNow = canRun(client);
    if (!runNow && waiters.length >= MAX_QUEUED) {
        throw new Error('overpass throttle: queue full');
    }
    held.set(client, mine + 1);
    if (runNow) running.add(client);
    else await new Promise<void>(start => waiters.push({ client, start }));
    try {
        return await fn();
    } finally {
        running.delete(client);
        const left = held.get(client)! - 1;
        if (left > 0) held.set(client, left);
        else held.delete(client);
        startWaiters();
    }
}
