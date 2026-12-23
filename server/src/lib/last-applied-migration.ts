// Reads how far a database has been migrated from drizzle's own migrations table.
import type pg from 'pg';

/**
 * The journal `when` of the newest APPLIED migration, or null on a database that has
 * never been migrated. drizzle's migrator reads the same value: the single greatest
 * `created_at` in the table. The caller owns the connection.
 */
export async function lastAppliedWhen(client: pg.Client): Promise<number | null> {
  try {
    const res = await client.query<{ created_at: string }>(
      'select created_at from drizzle.__drizzle_migrations order by created_at desc limit 1',
    );
    const row = res.rows[0];
    return row ? Number(row.created_at) : null;
  } catch (err) {
    // No migrations table yet (missing relation or missing schema) — a fresh database,
    // where every journal entry is pending. Any other error is a real problem and must
    // not be spent as "nothing applied", which would flag the whole history.
    const code = (err as { code?: string }).code;
    if (code === '42P01' || code === '3F000') return null;
    throw err;
  }
}
