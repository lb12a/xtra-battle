// The pinned Pokémon Showdown build: the reference for data, legality and battles.
import { createRequire } from 'node:module';
import path from 'node:path';
import { SHOWDOWN } from './paths.ts';

const require = createRequire(import.meta.url);
const sim = require(path.join(SHOWDOWN, 'dist/sim/index.js'));

export const { Dex, Teams, TeamValidator, BattleStream, Battle: PSBattle, PRNG } = sim as any;
export const SHOWDOWN_COMMIT = '7aa073fb2e466ad984fa24619312f87e42543a46';
export const toID = (x: unknown): string => String(x ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '');
