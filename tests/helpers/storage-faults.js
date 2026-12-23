// Fake localStorage write failures — a full store, or a setItem that throws.
import { vi } from 'vitest';

/** A jsdom-friendly stand-in for the browser's QuotaExceededError. */
export function quotaError() {
    const error = new Error('quota exceeded');
    error.name = 'QuotaExceededError';
    return error;
}

/**
 * Make setItem throw `makeError()` for every write `predicate(key, value)`
 * selects; the rest reach the real store. Returns the spy, whose mock.calls
 * hold every attempted write, failed ones included. The suite's afterEach must
 * call vi.restoreAllMocks() (installSyncLifecycle does).
 */
export function failSetItem(predicate, makeError = quotaError) {
    const real = Storage.prototype.setItem;
    return vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (key, value) {
        if (predicate(key, value)) throw makeError();
        return real.call(this, key, value);
    });
}
