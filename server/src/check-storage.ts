// Scheduled storage check — exits 1 when the database is on its way to the ceiling.
import 'dotenv/config';
import { createDb } from './db.js';
import { checkStorage } from './lib/service-storage.js';

const db = createDb(process.env.DATABASE_URL!);
try {
  const { ok, message } = await checkStorage(db);
  (ok ? console.log : console.error)(message);
  if (!ok) process.exitCode = 1;
} finally {
  await db.$client.end();
}
