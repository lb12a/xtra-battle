// Import this first: every test file gets its own empty data folder.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
export const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'xtrabattle-test-'));
process.env.XTRA_DATA = DIR;
process.on('exit', () => { try { fs.rmSync(DIR, { recursive: true, force: true, maxRetries: 3 }); } catch { /* still in use */ } });
