// Recording stand-ins for toast.js's showError / showWarning / showSuccess.
import { onTestFinished } from 'vitest';

const LOGS = { showError: 'errors', showWarning: 'warnings', showSuccess: 'successes' };

/**
 * Replace the three toast globals with recorders for the current test, and
 * return the messages each one receives, in call order. Call it from beforeEach
 * or from a test body.
 *
 * All three are always stubbed: a variant the suite did not expect is recorded
 * rather than thrown as a ReferenceError, so assert on the whole object when no
 * other toast may appear. Cleanup is registered here and runs after the suite's
 * afterEach hooks, also when the test failed. It covers these three globals
 * only, so it is independent of vi.unstubAllGlobals().
 *
 * @returns {{ errors: string[], warnings: string[], successes: string[] }}
 */
export function installToastStubs() {
    const toasts = { errors: [], warnings: [], successes: [] };
    for (const [name, log] of Object.entries(LOGS)) {
        const previous = Object.getOwnPropertyDescriptor(globalThis, name);
        globalThis[name] = (message) => { toasts[log].push(message); };
        onTestFinished(() => {
            if (previous) Object.defineProperty(globalThis, name, previous);
            else delete globalThis[name];
        });
    }
    return toasts;
}
