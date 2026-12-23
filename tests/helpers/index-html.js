// The real index.html as text — for suites that check or reuse the page's markup.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Not `new URL('…', import.meta.url)`: Vite rewrites that form in jsdom suites.
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

export const INDEX_HTML = readFileSync(resolve(ROOT, 'index.html'), 'utf8');
