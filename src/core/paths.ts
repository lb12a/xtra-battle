import path from 'node:path';
import fs from 'node:fs';

export const ROOT = path.resolve(import.meta.dirname, '../..');
export const DATA = process.env.XTRA_DATA ?? path.join(ROOT, 'data');
export const VENDOR = path.join(ROOT, 'vendor');
export const SHOWDOWN = path.join(VENDOR, 'pokemon-showdown');
/** XTRA_ENGINE lets a new build be measured while the app keeps running. */
export const ENGINE_EXE = process.env.XTRA_ENGINE ?? path.join(ROOT, 'engine/target/release', process.platform === 'win32' ? 'xtra-engine.exe' : 'xtra-engine');
export const MODELS = path.join(DATA, 'models');

for (const d of [DATA, MODELS, path.join(DATA, 'backups')]) fs.mkdirSync(d, { recursive: true });
