import './env.ts';
import fs from 'node:fs';
import path from 'node:path';
import { Store } from '../src/core/db.ts';
import { importTeam, speciesKey, teamHash } from '../src/core/team.ts';
import type { Team } from '../src/core/types.ts';
import { rebuildPool } from '../src/meta/pool.ts';

export const MD = 'gen9championsvgc2026regmd';
const read = (f: string) => fs.readFileSync(path.join(import.meta.dirname, 'fixtures', f), 'utf8');
export const GHOLDENGO_TEXT = read('gholdengo.txt');
export const gholdengo = (): Team => importTeam(GHOLDENGO_TEXT, MD).team;
/** Seventy real tournament lists, without names. */
export const REAL_TEAMS: { team: Team; placing: number; players: number; wins: number; losses: number }[] = JSON.parse(read('teams.json'));

/** A database with real opponents in it, as after the first update. */
export function filled(file?: string): Store {
  const db = new Store(file);
  if (!db.get('SELECT 1 FROM meta_teams')) {
    REAL_TEAMS.forEach((t, i) => db.run('INSERT INTO meta_teams(ref,format,source,hash,species,team,event,date,placing,players,wins,losses,points_known) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,0)', `t${i}`, MD, 'limitless', teamHash(t.team), speciesKey(t.team), JSON.stringify(t.team), 'Testturnier', Date.UTC(2026, 11, 10 + (i % 15)), t.placing, t.players, t.wins, t.losses));
    rebuildPool(db, MD);
  }
  return db;
}
