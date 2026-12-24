// Username + bearer-token generation for new cloud-backup accounts.
import { randomBytes } from 'node:crypto';
import type { Db } from './db.js';
import { schema } from './db.js';
import { errorCodes } from './lib/error-codes.js';
import { hashToken } from './lib/token-hash.js';
import adjectives from './wordlists/adjectives.js';
import nouns from './wordlists/nouns.js';

export function generateUsername(): string {
  const adj = adjectives[Math.floor(Math.random() * adjectives.length)];
  const noun = nouns[Math.floor(Math.random() * nouns.length)];
  const n = Math.floor(Math.random() * 100);
  return `${adj}-${noun}-${String(n)}`;
}

// 32 random bytes (256 bits) as URL-safe base64 — safe to carry in a URL fragment.
export function generateToken(): string {
  return randomBytes(32).toString('base64url');
}

export interface CreatedAccount {
  username: string;
  token: string;
}

// Postgres SQLSTATE for unique_violation.
const UNIQUE_VIOLATION = '23505';

// `genUsername` is injectable so tests can force a deterministic collision
// without mocking the ES-module namespace (which is fragile under module caching).
export async function createAccount(
  db: Db,
  ip: string | null,
  genUsername: () => string = generateUsername,
): Promise<CreatedAccount> {
  for (let attempt = 0; attempt < 10; attempt++) {
    const username = genUsername();
    // Fresh token each attempt so a unique-violation on accounts.token (the
    // digest is unique too) does not retry the same colliding secret.
    const token = generateToken();
    try {
      await db.insert(schema.accounts).values({
        username,
        token: hashToken(token),
        ipFirstSeen: ip ?? undefined,
      });
      return { username, token };
    } catch (err: unknown) {
      // unique violation on username PK or token digest — retry with a new pair
      if (errorCodes(err).includes(UNIQUE_VIOLATION)) {
        continue;
      }
      throw err;
    }
  }
  throw new RangeError('Failed to generate unique username after 10 attempts');
}
