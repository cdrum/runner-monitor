import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Minimal .env loader (KEY=value, # comments, optional quotes). Real environment
// variables win over the file.
const file = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '.env');
try {
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*?)\s*$/i);
    if (!m || line.trim().startsWith('#')) continue;
    // A quoted value ends at its closing quote (anything after, like a comment, is
    // dropped); an unquoted one ends at " #".
    const q = m[2].match(/^(['"])(.*?)\1(\s+#.*)?$/);
    const val = q ? q[2] : m[2].replace(/\s+#.*$/, '');
    if (!(m[1] in process.env)) process.env[m[1]] = val;
  }
} catch {}
