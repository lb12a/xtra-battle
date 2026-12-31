// Saved teams with versions. Nothing is overwritten: each change is a version.
import { tx } from './i18n.ts';
import type { Store } from './db.ts';
import { loadFormat } from './formats.ts';
import { check, normalise, noConstraints, violations } from './locks.ts';
import { openParts, problemsIn, type Open } from './draft.ts';
import { gapsOfAll, readTactics, type Tactic } from './tactics.ts';
import { teamHash } from './team.ts';
import type { Constraints, Team } from './types.ts';

export interface SavedTeam { id: number; name: string; format: string; notes: string; constraints: Constraints; current: number; team: Team; created: number; updated: number; problems: string[]; versions: number; /** What the lab still has to fill in. */ open: Open | null; tactics: (Tactic & { gaps: string[] })[] }

const row = (db: Store, r: any): SavedTeam => {
  const v = db.get('SELECT team FROM versions WHERE id=?', r.current)!;
  const team = JSON.parse(v.team) as Team;
  const f = loadFormat(r.format), constraints = normalise(JSON.parse(r.constraints), team);
  const tactics = JSON.parse(r.tactics) as Tactic[], gaps = gapsOfAll(f, team, tactics);
  return { id: r.id, name: r.name, format: r.format, notes: r.notes, constraints, current: r.current, team, created: r.created, updated: r.updated, problems: problemsIn(r.format, team), open: openParts(f, team, constraints), tactics: tactics.map((t, i) => ({ ...t, gaps: gaps[i] })), versions: db.get('SELECT COUNT(*) n FROM versions WHERE team_id=?', r.id)!.n };
};
export const listTeams = (db: Store): SavedTeam[] => db.all('SELECT * FROM teams WHERE archived=0 ORDER BY updated DESC').map((r) => row(db, r));
export function getTeam(db: Store, id: number): SavedTeam { const r = db.get('SELECT * FROM teams WHERE id=?', id); if (!r) throw new Error(tx`Team not found.`); return row(db, r); }
const log = (db: Store, id: number, text: string): void => { db.run('INSERT INTO changes(team_id,ts,text) VALUES(?,?,?)', id, Date.now(), text); };

export function createTeam(db: Store, name: string, format: string, team: Team, source = 'import', constraints?: Partial<Constraints>, tactics?: unknown): number {
  if (!team.length) throw new Error(tx`The team is empty.`);
  loadFormat(format);
  return db.tx(() => {
    const now = Date.now();
    const id = db.run('INSERT INTO teams(name,format,constraints,tactics,created,updated) VALUES(?,?,?,?,?,?)', name.trim().slice(0, 80) || tx`New team`, format, JSON.stringify(normalise(constraints ?? noConstraints(team.length), team)), JSON.stringify(readTactics(tactics)), now, now);
    const v = db.run('INSERT INTO versions(team_id,hash,team,label,source,created) VALUES(?,?,?,?,?,?)', id, teamHash(team), JSON.stringify(team), 'Original', source, now);
    db.run('UPDATE teams SET current=? WHERE id=?', v, id);
    log(db, id, tx`Team created.`);
    return id;
  });
}

/** Saves an edit as a new version. Locked details can only change after the
 *  user has opened the lock. */
export function saveVersion(db: Store, id: number, team: Team, label: string, source = 'edit'): number {
  const t = getTeam(db, id);
  if (teamHash(team) === teamHash(t.team)) return t.current;
  const bad = violations(t.team, team, t.constraints);
  if (bad.length) throw new Error(bad[0]);
  return db.tx(() => {
    const v = db.run('INSERT INTO versions(team_id,parent,hash,team,label,source,created) VALUES(?,?,?,?,?,?,?)', id, t.current, teamHash(team), JSON.stringify(team), label || tx`Edited`, source, Date.now());
    // Slots may have moved: locks follow their Pokémon.
    const locks = team.map((s, i) => { const k = t.team.findIndex((o) => o.species === s.species); return k >= 0 ? t.constraints.locks[k] : i < t.team.length && !team.some((x) => x.species === t.team[i].species) ? undefined : undefined; });
    db.run('UPDATE teams SET current=?, constraints=?, updated=? WHERE id=?', v, JSON.stringify(normalise({ ...t.constraints, locks: locks as any }, team)), Date.now(), id);
    log(db, id, tx`New version: ${label || tx`Edited`}.`);
    return v;
  });
}

export function useVersion(db: Store, id: number, version: number): void {
  const t = getTeam(db, id), v = db.get('SELECT * FROM versions WHERE id=? AND team_id=?', version, id);
  if (!v) throw new Error(tx`Version not found.`);
  const team = JSON.parse(v.team) as Team;
  const bad = violations(t.team, team, t.constraints);
  if (bad.length) throw new Error(tx`This version breaks your locks: ${bad[0]}`);
  const locks = team.map((s) => { const k = t.team.findIndex((o) => o.species === s.species); return k >= 0 ? t.constraints.locks[k] : undefined; });
  db.tx(() => {
    db.run('UPDATE teams SET current=?, constraints=?, updated=? WHERE id=?', version, JSON.stringify(normalise({ ...t.constraints, locks: locks as any }, team)), Date.now(), id);
    log(db, id, tx`Switched to version “${v.label}”.`);
  });
}

export function setTactics(db: Store, id: number, x: unknown): Tactic[] {
  const t = readTactics(x);
  getTeam(db, id);
  db.run('UPDATE teams SET tactics=?, updated=? WHERE id=?', JSON.stringify(t), Date.now(), id);
  log(db, id, tx`Tactics changed.`);
  return t;
}

export function setConstraints(db: Store, id: number, c: Partial<Constraints>): Constraints {
  const t = getTeam(db, id), n = normalise(c, t.team), f = loadFormat(t.format);
  for (const s of [...n.mustInclude, ...n.mustNotInclude, ...n.anyOf.flat()]) if (!f.dex.species.get(s).exists) throw new Error(tx`${s} is not a known Pokémon.`);
  for (const s of n.mustNotInclude) if (n.locks.some((l, i) => l.species && t.team[i].species === f.dex.species.get(s).name)) throw new Error(tx`${s} is locked and can't be excluded at the same time.`);
  db.run('UPDATE teams SET constraints=?, updated=? WHERE id=?', JSON.stringify(n), Date.now(), id);
  log(db, id, tx`Locks changed.`);
  return n;
}
export const problemsOf = (t: SavedTeam): string[] => check(t.team, t.team, t.constraints, t.format);
