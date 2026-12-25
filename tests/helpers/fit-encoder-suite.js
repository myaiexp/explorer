// Shared setup for the fit-encoder.js and fit-course-points.js suites — load, CRC reference, byte readers.
/**
 * fit-encoder.js is a non-module browser IIFE. The closure's helpers
 * (ByteWriter, crc16, toSemicircles, …) are on FitEncoder._internals, on the
 * same line as the public export so the file's line offsets stay put.
 * loadScripts evaluates that exact text with the file's URL, which is what
 * puts the file on the coverage report.
 *
 * Distance uses the canonical helpers from geo-utils.js, so
 * geo-utils.js must run in the realm first — exactly as it does in the browser load order; load.js's SCRIPT_DEPS lists geo-utils
 * as fit-encoder's dependency, so loadScripts('fit-encoder') pulls it in.
 */

import { beforeAll } from 'vitest';
import { loadScripts } from './load.js';

export let enc, internals, cues, CP;

/** Call once at a suite's top level. */
export function installFitEncoderSuite() {
    beforeAll(() => {
        loadScripts('fit-encoder', 'fit-course-points');
        enc = globalThis.FitEncoder;
        internals = enc._internals;
        cues = globalThis.FitCoursePoints;
        CP = cues.CP;
    });
}

// ── independent helpers (no dependency on the SUT) ───────────────────────────

// Bitwise CRC-16/ARC: reflected, poly 0xA001, init 0x0000, xorout 0. This is
// the canonical reference the FIT CRC must match. Implemented from first
// principles, independent of the SUT's nibble-table variant.
export function crc16arc_ref(bytes) {
    let crc = 0;
    for (const b of bytes) {
        crc ^= b & 0xFF;
        for (let i = 0; i < 8; i++) {
            crc = (crc & 1) ? ((crc >>> 1) ^ 0xA001) : (crc >>> 1);
        }
    }
    return crc & 0xFFFF;
}

export const u8a = (arr) => Uint8Array.from(arr);
export const readU16LE = (arr) => arr[0] | (arr[1] << 8);
export const readI32LE = (arr) => new DataView(u8a(arr).buffer).getInt32(0, true);
export const readU32LE = (arr) => new DataView(u8a(arr).buffer).getUint32(0, true);
