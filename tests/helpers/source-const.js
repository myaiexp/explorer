// Read a numeric constant out of source text — for parity suites comparing two deployables.
/** Throws when `const <name> = <digits>` is absent, so a reformat cannot pass as a match. */
export function numberConst(src, name) {
    const m = src.match(new RegExp(`(?:const|export const) ${name} = (\\d+)`));
    if (!m) throw new Error(`${name} numeric literal not found — did the format change?`);
    return Number(m[1]);
}
