// The error codes along an error's cause chain — SQLSTATEs and Node's E* codes.

// drizzle-orm wraps the driver error in a DrizzleQueryError and puts the real
// node-postgres DatabaseError (which carries the SQLSTATE `code`) on `.cause`,
// so the code is not on the top-level error.
// Depth-capped so a self-referential cause can't loop forever.
export function errorCodes(err: unknown): string[] {
  const codes: string[] = [];
  let e: unknown = err;
  for (let depth = 0; e != null && typeof e === 'object' && depth < 8; depth++) {
    const { code, cause } = e as { code?: unknown; cause?: unknown };
    // Callers log these, so anything not shaped like a code is dropped.
    if (typeof code === 'string' && /^[A-Z0-9_]{1,40}$/.test(code)) codes.push(code);
    e = cause;
  }
  return codes;
}
