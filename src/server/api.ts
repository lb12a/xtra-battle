// Every action the interface can take. Input is checked here; the modules
// below trust their callers.
import { getLang, setLang, tr, tx } from '../core/i18n.ts';
import fs from 'node:fs';
import path from 'node:path';
import { Store, zip } from '../core/db.ts';
import { listFormats, loadFormat, megaOf, profileOf, statOf } from '../core/formats.ts';
import { openParts, problemsIn } from '../core/draft.ts';
import { freeLock, normalise, violations } from '../core/locks.ts';
import { gapsOfAll, needs, readTactics } from '../core/tactics.ts';
import { Dex, SHOWDOWN_COMMIT, toID } from '../core/ps.ts';
import { exportTeam, fetchPokepaste, importTeam, pack, teamHash } from '../core/team.ts';
import { createTeam, getTeam, listTeams, saveVersion, setConstraints, setTactics, useVersion } from '../core/teams.ts';
import { STATS, type PSet, type Team } from '../core/types.ts';
import { DATA, VERSION } from '../core/paths.ts';
import { hash32 } from '../core/rng.ts';
import type { Engine } from '../engine/client.ts';
import { verifyEngine } from '../engine/verify.ts';
import { archetype, ROLE_LABEL, setRoles } from '../meta/archetype.ts';
import { CATEGORY_LABEL, loadPool, REAL, rebuildPool, weigh } from '../meta/pool.ts';
import { PROVIDERS, updateMeta } from '../meta/providers.ts';
import { metaReport, metaTeams, timeline } from '../meta/stats.ts';
import { describe, OPS } from '../opt/operators.ts';
import { cellOf, merge, paired, score, tail, type Cell } from '../opt/stats.ts';
import { league, Trainer } from '../opt/trainer.ts';
import { gameplan } from '../report/gameplan.ts';
import { parseReplay } from '../report/replay.ts';
import { scout } from '../report/scout.ts';
import { speedTable, survival } from '../report/statlab.ts';
import { engineProblems, payoff, showcase } from '../report/tactics.ts';
import { PRESETS, type Governor } from './governor.ts';
import type { Runs } from './runs.ts';

export interface App { db: Store; e: Engine; gov: Governor; runs: Runs; send: (kind: string, data: any) => void; started: number }
type P = Record<string, any>;

const str = (x: unknown, what: string, max = 400): string => { if (typeof x !== 'string' || !x.trim()) throw new Error(tx`${what} is missing.`); return x.slice(0, max); };
const int = (x: unknown, what: string): number => { const n = Number(x); if (!Number.isInteger(n) || n < 0) throw new Error(tx`${what} is invalid.`); return n; };

export function defaultFormat(db: Store): string { return db.kv('format', 'gen9championsvgc2026regmd'); }

/** Team from the client: rebuilt through the importer, so names are canonical. */
function teamIn(x: any, format: string): Team {
  if (!Array.isArray(x)) throw new Error(tx`The team is missing.`);
  return importTeam(JSON.stringify(x), format).team;
}

/** Battles need six finished sets. */
function ready(f: string, team: Team): Team {
  if (openParts(loadFormat(f), team)) throw new Error(tx`This team still has open spots. Fill them in, or start a run and let the lab do it.`);
  const bad = loadFormat(f).validate(team);
  if (bad.length) throw new Error(bad[0]);
  return team;
}

let dexCache: { id: string; data: any } | null = null;
function dexOf(id: string) {
  if (dexCache?.id === id) return dexCache.data;
  const f = loadFormat(id), moveIx = new Map<string, number>(), moves: any[] = [];
  const species = [...f.species.values()].map((s) => ({
    name: s.name, types: s.types, base: STATS.map((k) => s.base[k]), abilities: s.abilities, weight: s.weight,
    moves: s.moves.map((m) => { let i = moveIx.get(m); if (i === undefined) { const x = f.dex.moves.get(m); moveIx.set(m, (i = moves.length)); moves.push({ name: x.name, type: x.type, cat: x.category, bp: x.basePower, acc: x.accuracy === true ? null : x.accuracy, prio: x.priority, target: x.target, desc: x.shortDesc }); } return i; }),
  }));
  const megas = [...f.megaStones].flatMap(([item, ps]) => ps.map((p) => { const s = f.dex.species.get(p.mega); return { item, user: p.user, name: s.name, types: s.types, base: STATS.map((k) => s.baseStats[k]), ability: s.abilities[0] }; }));
  const abil = new Set(species.flatMap((s) => s.abilities).concat(megas.map((m) => m.ability)));
  const data = { profile: f.profile, species, moves, megas, items: f.items.map((n) => ({ name: n, desc: f.dex.items.get(n).shortDesc })), natures: f.natures, abilities: [...abil].map((a) => ({ name: a, desc: f.dex.abilities.get(a).shortDesc })) };
  dexCache = { id, data };
  return data;
}

const jobs = new Map<string, Promise<any>>();
/** Long work reports progress over the event stream and is never started twice. */
function job(app: App, id: string, f: (tick: (p: number, what: string) => void) => Promise<any>): Promise<any> {
  const old = jobs.get(id);
  if (old) return old;
  const p = f((x, what) => app.send('job', { id, p: x, what })).finally(() => { jobs.delete(id); app.send('job', { id, p: 1, done: true }); });
  jobs.set(id, p);
  return p;
}

async function ensureModel(app: App, format: string): Promise<string> {
  if (loaded.format === format) return loaded.name;
  const name = await new Trainer(app.db, app.e, format).load();
  loaded = { format, name };
  return name;
}
let loaded = { format: '', name: '' };

async function fastFormats(app: App): Promise<Set<string>> {
  const ids = listFormats().map((f) => f.id);
  const r = await app.e.send({ op: 'supports', formats: ids });
  return new Set(ids.filter((_, i) => r.supported[i]));
}

/** Measures teams on one group of the pool. Same opponents and seeds for all. */
async function measure(app: App, format: string, teams: Team[], split: 'select' | 'holdout' | 'train', n: number, agent = 'search-fast', prio = 15) {
  const pool = loadPool(app.db, format).filter((o) => o.split === split && REAL.includes(o.category));
  if (pool.length < 5) throw new Error(tx`This format has no opponent teams. Update the metagame data.`);
  const w = weigh(pool), packs = [...teams.map(pack), ...pool.map((o) => pack(o.team))];
  const r = await app.e.eval({ format, teams: packs, agents: [agent, agent], prio, matchups: teams.flatMap((_, i) => pool.map((o, j) => ({ a: i, b: teams.length + j, n, seed: hash32(`m:${split}:${o.id}`) }))) });
  const cells = teams.map(() => new Map<number, Cell>());
  r.matchups.forEach((m, k) => merge(cells[Math.floor(k / pool.length)], pool[k % pool.length].id, cellOf(m)));
  return { pool, w, cells, scores: cells.map((c) => score(c, w)), tails: cells.map((c) => tail(c, w, 0.1)) };
}

const groupsOf = (pool: { id: number; archetype: string }[], w: Map<number, number>, c: Map<number, Cell>) => {
  const g = new Map<string, { q: number; s: number; n: number }>();
  for (const o of pool) { const x = c.get(o.id), n = x ? x.w + x.l + x.t : 0; if (!x || !n) continue; const y = g.get(o.archetype) ?? { q: 0, s: 0, n: 0 }, q = w.get(o.id)!; y.q += q; y.s += q * ((x.w + x.t / 2) / n); y.n += n; g.set(o.archetype, y); }
  return [...g].map(([name, x]) => ({ name, share: x.q, rate: x.s / x.q, games: x.n })).sort((a, b) => b.share - a.share);
};

export const API: Record<string, (app: App, p: P) => any> = {
  'app.info': async (app) => ({ format: defaultFormat(app.db), profile: profileOf(defaultFormat(app.db)), formats: listFormats().map((f) => ({ id: f.id, name: f.name })), version: VERSION, theme: app.db.kv('theme', 'dark'), lang: getLang(), started: app.started, showdown: SHOWDOWN_COMMIT, model: await ensureModel(app, defaultFormat(app.db)), presets: PRESETS, ops: OPS, categories: CATEGORY_LABEL, data: DATA, engineRestarts: app.e.restarts }),
  'app.lang': (app, p) => { const l = p.lang === 'de' ? 'de' : 'en'; app.db.setKv('lang', l); setLang(l); return {}; },
  'app.theme': (app, p) => { app.db.setKv('theme', p.theme === 'light' ? 'light' : 'dark'); return {}; },
  'dex': (app, p) => dexOf(p.format ?? defaultFormat(app.db)),

  // ---- teams
  'teams.list': (app) => listTeams(app.db).map((t) => ({ ...t, last: app.db.get("SELECT label, stats, created FROM versions WHERE team_id=? AND source='lab' ORDER BY id DESC LIMIT 1", t.id) ?? null })),
  'teams.get': (app, p) => { const t = getTeam(app.db, int(p.id, 'Team')); return { ...t, archetype: t.open?.slots ? '' : archetype(loadFormat(t.format), t.team), text: exportTeam(t.team, t.format), history: app.db.all('SELECT id, parent, hash, team, label, source, run_id, stats, created FROM versions WHERE team_id=? ORDER BY id DESC', t.id).map((v) => ({ ...v, team: JSON.parse(v.team), stats: v.stats ? JSON.parse(v.stats) : null, change: describe(t.team, JSON.parse(v.team)), blocked: violations(t.team, JSON.parse(v.team), t.constraints)[0] ?? null })), changes: app.db.all('SELECT ts, text FROM changes WHERE team_id=? ORDER BY id DESC LIMIT 60', t.id) }; },
  'teams.parse': async (app, p) => { const text = str(p.text, 'Text', 30000), src = /^https?:\/\/\S+$/.test(text.trim()) ? await fetchPokepaste(text) : text; const f = p.format ?? defaultFormat(app.db), r = importTeam(src, f), open = openParts(loadFormat(f), r.team); return { ...r, playable: !r.problems.length, problems: problemsIn(f, r.team), open, archetype: open?.slots ? '' : archetype(loadFormat(f), r.team), text: exportTeam(r.team, f) }; },
  'teams.check': (app, p) => { const f = p.format ?? defaultFormat(app.db), team = teamIn(p.team, f); return { team, problems: problemsIn(f, team), open: openParts(loadFormat(f), team, p.constraints ? normalise(p.constraints, team) : undefined), playable: !loadFormat(f).validate(team).length, text: exportTeam(team, f) }; },
  'teams.create': (app, p) => { const f = p.format ?? defaultFormat(app.db); return { id: createTeam(app.db, str(p.name ?? tx`New team`, 'Name', 80), f, teamIn(p.team, f), 'import', p.constraints, p.tactics) }; },
  'teams.save': (app, p) => { const t = getTeam(app.db, int(p.id, 'Team')); return { version: saveVersion(app.db, t.id, teamIn(p.team, t.format), String(p.label ?? '').slice(0, 80)) }; },
  'teams.use': (app, p) => { useVersion(app.db, int(p.id, 'Team'), int(p.version, 'Version')); return {}; },
  'teams.locks': (app, p) => setConstraints(app.db, int(p.id, 'Team'), p.constraints ?? {}),
  'teams.rename': (app, p) => { app.db.run('UPDATE teams SET name=?, notes=?, updated=? WHERE id=?', str(p.name, 'Name', 80), String(p.notes ?? '').slice(0, 4000), Date.now(), int(p.id, 'Team')); return {}; },
  'teams.duplicate': (app, p) => { const t = getTeam(app.db, int(p.id, 'Team')); return { id: createTeam(app.db, tx`${t.name} (copy)`, t.format, t.team, 'copy', t.constraints, t.tactics) }; },
  // Archived, not deleted: it can be brought back from the settings.
  'teams.archive': (app, p) => { app.db.run('UPDATE teams SET archived=? WHERE id=?', p.undo ? 0 : 1, int(p.id, 'Team')); return {}; },
  'teams.archived': (app) => app.db.all('SELECT id, name, format, updated FROM teams WHERE archived=1 ORDER BY updated DESC'),
  'teams.export': (app, p) => { const t = getTeam(app.db, int(p.id, 'Team')); return { text: exportTeam(t.team, t.format), json: JSON.stringify({ app: 'xtrabattle', v: 1, name: t.name, format: t.format, team: t.team, constraints: t.constraints, tactics: readTactics(t.tactics) }, null, 2) }; },
  /** Fills up a team around the given Pokémon; they start fully locked. */
  'teams.complete': (app, p) => {
    const f = p.format ?? defaultFormat(app.db), given = importTeam(str(p.text, 'Text', 20000), f).team, s = scout(app.db, f, given.map((x) => ({ ...x, moves: x.moves })));
    // What was given stays; nature and points are filled in when missing.
    const team = s.team, bad = loadFormat(f).validate(team);
    return { team, problems: bad, added: s.added, constraints: normalise({ locks: team.map((x) => { const g = given.find((q) => q.species === x.species); return g ? { species: true, item: !!g.item, ability: !!g.ability, nature: false, points: false, moves: g.moves } : freeLock(); }) }, team) };
  },
  'teams.measure': (app, p) => {
    const f = p.format ?? defaultFormat(app.db), teams = (p.teams as any[]).slice(0, 6).map((t) => teamIn(t, f));
    for (const t of teams) ready(f, t);
    return job(app, `measure:${teams.map(teamHash).join()}`, async () => {
      await ensureModel(app, f);
      const r = await measure(app, f, teams, 'holdout', p.games === 'viele' ? 20 : 8, 'search');
      return { opponents: r.pool.length, rows: teams.map((t, i) => ({ ...r.scores[i], worst: r.tails[i], groups: groupsOf(r.pool, r.w, r.cells[i]), diff: i ? paired(r.cells[i], r.cells[0], r.w) : null, change: i ? describe(teams[0], t) : '' })) };
    });
  },

  // ---- tactics
  'tactics.check': async (app, p) => {
    const t = getTeam(app.db, int(p.id, 'Team')), f = loadFormat(t.format), list = readTactics(p.tactics), bad = await engineProblems(app.e, t.format, list), gaps = gapsOfAll(f, t.team, list);
    return { tactics: list, info: list.map((x, i) => ({ problem: bad[i], gaps: gaps[i], needs: needs(x) })) };
  },
  'tactics.save': async (app, p) => {
    const t = getTeam(app.db, int(p.id, 'Team')), list = readTactics(p.tactics), bad = await engineProblems(app.e, t.format, list), i = bad.findIndex(Boolean);
    if (i >= 0) throw new Error(`${list[i].name}: ${bad[i]}`);
    return { tactics: setTactics(app.db, t.id, list) };
  },
  'tactics.test': (app, p) => {
    const t = getTeam(app.db, int(p.id, 'Team')), x = readTactics([p.tactic])[0], team = ready(t.format, t.team);
    if (jobs.has('tactic-test')) throw new Error(tx`Another comparison is still running.`);
    return job(app, 'tactic-test', async (tick) => { await ensureModel(app, t.format); return payoff(app.db, app.e, t.format, team, x, (d) => tick(d, tx`Playing the same games with and without the tactic`)); });
  },
  'tactics.watch': (app, p) => {
    const t = getTeam(app.db, int(p.id, 'Team')), x = readTactics([p.tactic])[0], team = ready(t.format, t.team);
    if (jobs.has('tactic-watch')) throw new Error(tx`Another game is still being played.`);
    return job(app, 'tactic-watch', async () => { await ensureModel(app, t.format); return showcase(app.db, app.e, t.format, team, x, int(p.seed ?? 1, 'Seed')); });
  },

  // ---- laboratory
  /** What a run would start from: locks, tactics and open spots together. */
  'run.preview': (app, p) => { const x = app.runs.plan(int(p.team, 'Team'), p.hold !== false); return { team: x.team, locks: x.c.locks, open: openParts(loadFormat(x.format), x.team, x.c), tactics: x.tactics.map((t) => t.name), known: app.db.get('SELECT COUNT(DISTINCT c.hash) n FROM candidates c JOIN runs r ON r.id=c.run_id WHERE r.format=? AND c.games>0', x.format)!.n }; },
  'run.start': async (app, p) => { const t = getTeam(app.db, int(p.team, 'Team')); if (!(await fastFormats(app)).has(t.format)) throw new Error(tx`This format has no verified fast simulator yet, so teams can't be optimized there.`); await ensureModel(app, t.format); return { id: app.runs.start(t.id, {}, p.hold !== false) }; },
  'run.pause': async (app) => { await app.runs.pause(); return {}; },
  'run.resume': async (app, p) => { const r = app.db.get('SELECT format FROM runs WHERE id=?', int(p.id, tx`Run`)); if (!r) throw new Error(tx`Run not found.`); await ensureModel(app, r.format); await app.runs.resume(int(p.id, tx`Run`)); return {}; },
  'run.finish': async (app, p) => { await app.runs.finish(int(p.id, tx`Run`)); return {}; },
  'run.save': (app) => { app.runs.lab?.save(); return { at: Date.now() }; },
  'run.open': (app, p) => { app.runs.open(int(p.id, tx`Run`)); return {}; },
  'run.current': (app) => ({ state: app.runs.state, error: app.runs.error, lab: app.runs.snapshot() }),
  'run.list': (app) => app.db.all('SELECT r.id, r.team_id, r.format, r.state, r.created, r.updated, r.summary, t.name FROM runs r LEFT JOIN teams t ON t.id=r.team_id ORDER BY r.id DESC LIMIT 100').map((r) => ({ ...r, summary: JSON.parse(r.summary) })),
  'run.events': (app, p) => app.db.all('SELECT id, ts, kind, text FROM run_events WHERE run_id=? ORDER BY id DESC LIMIT 200', int(p.id, tx`Run`)),
  'run.history': (app, p) => { const h = app.db.all('SELECT ts, games, best, incumbent, heat, variants FROM history WHERE run_id=? ORDER BY ts', int(p.id, tx`Run`)); const k = Math.ceil(h.length / 300); return h.filter((_, i) => i % k === 0 || i === h.length - 1); },
  'run.candidates': (app, p) => { const o = JSON.parse(app.db.get('SELECT config FROM runs WHERE id=?', int(p.id, tx`Run`))?.config ?? 'null')?.original; return app.db.all(`SELECT * FROM candidates WHERE run_id=? AND games>=? ORDER BY ${p.sort === 'new' ? 'created' : 'score - 1.0*se'} DESC LIMIT 80`, int(p.id, tx`Run`), p.sort === 'new' ? 0 : 500).map((c) => ({ ...c, team: JSON.parse(c.team), change: o ? describe(o, JSON.parse(c.team)) : '' })); },
  'run.failures': (app, p) => app.db.all('SELECT kind, count, data FROM failures WHERE run_id=? ORDER BY count DESC LIMIT 40', int(p.id, tx`Run`)).map((x) => ({ ...x, data: JSON.parse(x.data) })),
  /** Keeps any variant of a run as a version of its team. */
  'run.adopt': (app, p) => { const c = app.db.get('SELECT c.team, r.team_id FROM candidates c JOIN runs r ON r.id=c.run_id WHERE c.run_id=? AND c.hash=?', int(p.id, tx`Run`), str(p.hash, tx`Variant`)); if (!c) throw new Error(tx`Variant not found.`); return { version: saveVersion(app.db, c.team_id, JSON.parse(c.team), tx`From run ${p.id}`, 'lab'), team: c.team_id }; },

  // ---- metagame
  'meta.report': (app, p) => metaReport(app.db, p.format ?? defaultFormat(app.db)),
  'meta.timeline': (app, p) => timeline(app.db, p.format ?? defaultFormat(app.db), str(p.species, 'Pokémon')),
  'meta.sources': (app, p) => { const f = p.format ?? defaultFormat(app.db), rows = app.db.all('SELECT * FROM sources WHERE format=?', f); return { auto: app.db.kv('autoUpdate', true), prior: app.db.get('SELECT source_format, month FROM usage_prior WHERE format=?', f) ?? null, list: PROVIDERS.map((q) => rows.find((r) => r.id === q.id) ?? { id: q.id, label: q.label, url: q.url, ok: 0, last_ok: null, last_try: null, rows: 0, note: tx`Not fetched yet` }) }; },
  'meta.auto': (app, p) => { app.db.setKv('autoUpdate', !!p.on); return {}; },
  'meta.update': (app, p) => job(app, 'meta', async (tick) => { const f = p.format ?? defaultFormat(app.db), r = await updateMeta(app.db, f, p.only, (x, what) => tick(x, tr(what))); let pool = null; try { pool = rebuildPool(app.db, f); } catch (e) { pool = { note: (e as Error).message }; } return { sources: r, pool }; }),
  'meta.teams': (app, p) => { const q = toID(p.q ?? ''), a = p.archetype; return metaTeams(app.db, p.format ?? defaultFormat(app.db)).filter((t) => (!q || t.species.includes(q) || toID(t.event).includes(q)) && (!a || t.archetype === a)).sort((x, y) => (p.sort === 'date' ? y.date - x.date : y.quality - x.quality)).slice(0, 120); },
  'pool.list': (app, p) => {
    const f = p.format ?? defaultFormat(app.db), list = loadPool(app.db, f, app.runs.lab?.runId ?? null), train = list.filter((o) => o.split === 'train'), w = weigh(train), snap = app.runs.lab;
    const cells = snap && snap.format === f ? snap.cellsOfBest() : null;
    return { counts: app.db.all('SELECT category, split, COUNT(*) n FROM opponents WHERE format=? AND active=1 GROUP BY 1,2', f), list: list.map((o) => { const c = cells?.get(o.id); return { id: o.id, category: o.category, split: o.split, label: o.label, archetype: o.archetype, origin: o.origin, weight: w.get(o.id) ?? 0, species: o.team.map((s) => s.species), result: c ? { w: c.w, l: c.l, t: c.t } : null }; }).sort((a, b) => b.weight - a.weight) };
  },
  'pool.team': (app, p) => { const r = app.db.get('SELECT * FROM opponents WHERE id=?', int(p.id, tx`Opponent`)); if (!r) throw new Error(tx`Opponent not found.`); return { ...r, team: JSON.parse(r.team), text: exportTeam(JSON.parse(r.team), r.format) }; },
  'pool.rebuild': (app, p) => rebuildPool(app.db, p.format ?? defaultFormat(app.db)),
  'counter': (app, p) => {
    const f = p.format ?? defaultFormat(app.db), id = toID(str(p.species, 'Pokémon')), out = new Map<string, [number, number]>();
    for (const r of app.db.all('SELECT a, b, kos FROM duels WHERE format=? AND (a=? OR b=?)', f, id, id)) { const o = r.a === id ? r.b : r.a, x = out.get(o) ?? [0, 0]; x[r.a === id ? 1 : 0] += r.kos; out.set(o, x); }
    const d = loadFormat(f).dex;
    return [...out].filter((x) => x[1][0] + x[1][1] >= 20).map(([s, [won, lost]]) => ({ species: d.species.get(s).name, won, lost, rate: (won + 2) / (won + lost + 4) })).sort((a, b) => b.rate - a.rate);
  },

  // ---- matchups
  'scout': (app, p) => { const f = p.format ?? defaultFormat(app.db), text = str(p.text, 'Text', 20000); let sets: Partial<PSet>[]; if (/^\s*-|Ability:|@|\|/m.test(text)) sets = importTeam(text, f).team.map((s) => ({ ...s, ability: s.ability || undefined, item: s.item || undefined })); else { const d = loadFormat(f).dex; sets = text.split(/[\n,;/]+/).map((x) => x.trim()).filter(Boolean).map((n) => { const s = d.species.get(n); if (!s.exists) throw new Error(tx`“${n}” is unknown.`); return { species: s.isMega ? s.baseSpecies : s.name, ...(s.isMega ? { item: s.requiredItem } : {}) }; }); } const r = scout(app.db, f, sets.slice(0, 6)); return { ...r, archetype: archetype(loadFormat(f), r.team), problems: loadFormat(f).validate(r.team), roles: r.team.map((s) => [...setRoles(loadFormat(f), s)].map((x) => ROLE_LABEL[x])), text: exportTeam(r.team, f) }; },
  'plan.make': async (app, p) => {
    const f = p.format ?? defaultFormat(app.db), mine = teamIn(p.mine, f), foe = teamIn(p.foe, f);
    for (const [t, n] of [[mine, tx`Your team`], [foe, tx`The opposing team`]] as [Team, string][]) try { ready(f, t); } catch (e) { throw new Error(`${n}: ${(e as Error).message}`); }
    const key = `${teamHash(mine)}:${teamHash(foe)}`;
    return job(app, `plan`, async (tick) => { await ensureModel(app, f); const r = await gameplan(app.e, f, mine, foe, { thorough: !!p.thorough, tick }); app.db.run('INSERT INTO plans VALUES(?,?,?,?) ON CONFLICT(key) DO UPDATE SET data=excluded.data, created=excluded.created', key, f, JSON.stringify({ ...r, name: String(p.name ?? '').slice(0, 80) }), Date.now()); return { key, ...r }; });
  },
  'plan.list': (app) => app.db.all('SELECT key, format, data, created FROM plans ORDER BY created DESC LIMIT 60').map((r) => { const d = JSON.parse(r.data); return { key: r.key, format: r.format, created: r.created, name: d.name, foe: d.foe.map((s: PSet) => s.species), mine: d.mine.map((s: PSet) => s.species), overall: d.overall, foeType: d.foeType }; }),
  'plan.get': (app, p) => { const r = app.db.get('SELECT * FROM plans WHERE key=?', str(p.key, 'Plan')); if (!r) throw new Error(tx`Plan not found.`); return { key: r.key, ...JSON.parse(r.data) }; },
  'portfolio': (app, p) => job(app, 'portfolio', async () => {
    const f = p.format ?? defaultFormat(app.db), ts = listTeams(app.db).filter((t) => t.format === f && !loadFormat(f).validate(t.team).length && (!p.ids?.length || p.ids.includes(t.id))).slice(0, 8);
    if (!ts.length) throw new Error(tx`There is no playable team in this format yet.`);
    await ensureModel(app, f);
    // The final-test opponents only measure. The choice is made on others.
    const r = await measure(app, f, ts.map((t) => t.team), 'holdout', 8), d = ts.length > 1 ? await measure(app, f, ts.map((t) => t.team), 'select', 8) : r;
    // Which teams together leave the fewest bad matchups, if you may choose.
    const val = (ids: number[]) => d.pool.reduce((s, o) => s + d.w.get(o.id)! * Math.max(...ids.map((i) => { const c = d.cells[i].get(o.id)!; return (c.w + c.t / 2 + 2) / (c.w + c.l + c.t + 4); })), 0);
    const pick: number[] = [];
    while (pick.length < Math.min(3, ts.length)) { const k = ts.map((_, i) => i).filter((i) => !pick.includes(i)).sort((a, b) => val([...pick, b]) - val([...pick, a]))[0]; pick.push(k); }
    return { opponents: r.pool.length, judges: d.pool.length, teams: ts.map((t, i) => ({ id: t.id, name: t.name, species: t.team.map((s) => s.species), ...r.scores[i], worst: r.tails[i], groups: groupsOf(r.pool, r.w, r.cells[i]) })), pick: pick.map((i, k) => ({ id: ts[i].id, name: ts[i].name, covered: val(pick.slice(0, k + 1)) })) };
  }),

  // ---- tools
  'calc': async (app, p) => { const f = p.format ?? defaultFormat(app.db); return app.e.send({ op: 'calc', format: f, attacker: pack(teamIn([p.attacker], f)), defender: pack(teamIn([p.defender], f)), move: str(p.move, tx`Move`), samples: 1500, opts: p.opts ?? {} }); },
  'stats': (app, p) => { const f = loadFormat(p.format ?? defaultFormat(app.db)), s = p.set as PSet, m = megaOf(f, s); return { own: STATS.map((k) => statOf(f, s, k)), mega: m ? { name: m, stats: STATS.map((k) => statOf(f, s, k, m)) } : null }; },
  'lab.speed': (app, p) => { const f = p.format ?? defaultFormat(app.db); return speedTable(f, teamIn([p.set], f)[0], metaTeams(app.db, f)); },
  'lab.survive': (app, p) => { const f = p.format ?? defaultFormat(app.db); return survival(app.e, f, teamIn([p.attacker], f)[0], teamIn([p.defender], f)[0], str(p.move, tx`Move`), p.opts ?? {}, Math.min(1, Math.max(0.5, Number(p.goal) || 0.99))); },
  /** Plays one game of the laboratory again and tries other moves at the
   *  turns that cost the most. */
  'replay.lab': (app, p) => job(app, 'replay', async () => {
    const f = p.format ?? defaultFormat(app.db), a = pack(ready(f, teamIn(p.mine, f))), b = pack(ready(f, teamIn(p.foe, f)));
    await ensureModel(app, f);
    const seed = int(p.seed ?? 1, 'Seed');
    let game = int(p.game ?? 0, tx`Battle`);
    if (p.find === 'loss') { const r = await app.e.eval({ format: f, teams: [a, b], matchups: [{ a: 0, b: 1, n: 24, seed }], agents: ['search', 'search'], detail: true, prio: 20 }); const l = r.matchups[0].lostSeeds ?? []; if (!l.length) return { none: true, record: r.matchups[0] }; game = l[0]; }
    return { game, seed, ...(await app.e.send({ op: 'analyze', format: f, a, b, agent: 'search', seed, game, critical: 3, playouts: 60 })) };
  }),
  'replay.read': async (app, p) => {
    let log = str(p.text, 'Replay', 2_000_000);
    const m = /^https:\/\/replay\.pokemonshowdown\.com\/([a-z0-9-]+)(?:\?\S*)?$/.exec(log.trim());
    if (m) { const r = await fetch(`https://replay.pokemonshowdown.com/${m[1]}.log`, { signal: AbortSignal.timeout(15000) }); if (!r.ok) throw new Error(tx`The replay could not be loaded (status ${r.status}).`); log = await r.text(); }
    const s = parseReplay(log, p.format ?? defaultFormat(app.db));
    const id = app.db.run('INSERT INTO replays(format,name,log,summary,created) VALUES(?,?,?,?,?)', s.format, tx`${s.sides[0].name || tx`Player 1`} vs. ${s.sides[1].name || tx`Player 2`}`, zip(log), JSON.stringify(s), Date.now());
    return { id, ...s };
  },
  'replay.list': (app) => app.db.all('SELECT id, format, name, created FROM replays ORDER BY id DESC LIMIT 100'),
  'replay.get': (app, p) => { const r = app.db.get('SELECT * FROM replays WHERE id=?', int(p.id, 'Replay')); if (!r) throw new Error(tx`Replay not found.`); return { id: r.id, ...JSON.parse(r.summary) }; },

  // ---- formats, engine, settings
  'formats.list': async (app) => { const fast = await fastFormats(app); return { current: defaultFormat(app.db), commit: SHOWDOWN_COMMIT, news: app.db.kv('formatNews', null), list: listFormats().map((f) => ({ ...f, fast: fast.has(f.id), teams: app.db.get("SELECT COUNT(*) n FROM meta_teams WHERE format=? AND source<>'ladder'", f.id)!.n, completed: app.db.get("SELECT COUNT(*) n FROM meta_teams WHERE format=? AND source='ladder'", f.id)!.n, check: app.db.get('SELECT battles, identical, failed, created FROM checks WHERE format=? ORDER BY id DESC LIMIT 1', f.id) ?? null, model: app.db.get("SELECT name, games FROM models WHERE format=? AND status='current'", f.id) ?? null })) }; },
  'formats.use': async (app, p) => { const id = str(p.format, 'Format'); loadFormat(id); app.db.setKv('format', id); dexCache = null; return { model: await ensureModel(app, id) }; },
  /** Compares the pinned rules with Showdown's current format list. */
  'formats.news': async (app) => {
    const r = await fetch('https://raw.githubusercontent.com/smogon/pokemon-showdown/master/config/formats.ts', { signal: AbortSignal.timeout(20000) });
    if (!r.ok) throw new Error(tx`The format list can't be reached (status ${r.status}).`);
    const names = [...(await r.text()).matchAll(/name:\s*"(\[Gen 9[^"]*(?:VGC|BSS|Battle Stadium)[^"]*)"/g)].map((m) => m[1]).filter((n) => !/Draft|Custom/i.test(n));
    if (!names.length) throw new Error(tx`The format list has an unknown layout.`);
    const news = { at: Date.now(), found: names.length, fresh: names.filter((n) => !Dex.formats.get(n).exists), gone: listFormats().map((f) => f.name).filter((n) => /VGC|BSS/.test(n) && !names.includes(n)) };
    app.db.setKv('formatNews', news);
    return news;
  },
  'formats.verify': (app, p) => job(app, 'verify', async (tick) => {
    const f = str(p.format, 'Format'), n = Math.min(3000, int(p.battles ?? 300, tx`Count`));
    const teams = loadPool(app.db, f).map((o) => pack(o.team));
    if (teams.length < 4) throw new Error(tx`The comparison needs real teams. Update the metagame data first.`);
    const r = await verifyEngine(app.e, f, teams, n, ['random', 'greedy', 'heuristic', 'search-fast'], Date.now() % 1e8, (d) => tick(d / n, tx`${d} of ${n} battles`));
    app.db.run('INSERT INTO checks(format,battles,identical,failed,data,created) VALUES(?,?,?,?,?,?)', f, r.battles, r.identical, r.failed.length, JSON.stringify({ diverged: r.diverged.slice(0, 20), failed: r.failed.slice(0, 20), turns: r.turns, ms: r.ms }), Date.now());
    return { battles: r.battles, identical: r.identical, turns: r.turns, ms: r.ms, failed: r.failed.length, diverged: r.diverged.slice(0, 5) };
  }),
  'model.list': (app, p) => app.db.all('SELECT id, name, status, games, metrics, created FROM models WHERE format=? ORDER BY id DESC LIMIT 40', p.format ?? defaultFormat(app.db)).map((m) => ({ ...m, metrics: JSON.parse(m.metrics) })),
  'model.train': (app, p) => job(app, 'train', async (tick) => {
    if (app.runs.state === 'running') throw new Error(tx`Pause the optimization first. Both at once would slow each other down.`);
    const f = defaultFormat(app.db), t = new Trainer(app.db, app.e, f), n = Math.min(40, Math.max(1, int(p.steps ?? 3, tx`Steps`))), out = [];
    await ensureModel(app, f);
    app.gov.active = true;
    try { for (let k = 0; k < n; k++) { tick(k / n, tx`Step ${k + 1} of ${n}: self-play and league`); const r = await t.step(8000, (Date.now() % 1e9) + k * 7_919_000); out.push(r); if (r.promoted) loaded = { format: f, name: r.name }; } } finally { app.gov.active = false; }
    return out;
  }),
  'model.league': (app) => job(app, 'league', async (tick) => {
    const f = defaultFormat(app.db), teams = loadPool(app.db, f).filter((o) => o.split === 'train').map((o) => pack(o.team)), out = [];
    await ensureModel(app, f); await app.e.send({ op: 'model', name: 'hand' });
    const rows: [string, any, any, number][] = [[tx`Greedy vs. random`, 'greedy', 'random', 4000], [tx`Heuristic vs. greedy`, 'heuristic', 'greedy', 4000], [tx`Fast search vs. heuristic`, 'search-fast', 'heuristic', 2000], [tx`Search vs. fast search`, 'search', 'search-fast', 2000], [tx`Deep search vs. search`, 'search-deep', 'search', 600], [tx`Learned evaluation vs. hand-written rules`, { kind: 'search-fast', model: 'current' }, { kind: 'search-fast', model: 'hand' }, 3000]];
    for (const [i, [name, a, b, n]] of rows.entries()) { tick(i / rows.length, name); out.push({ name, ...(await league(app.e, f, teams, a, b, n, Date.now() % 1e8, 10)) }); }
    app.db.setKv(`league:${f}`, { at: Date.now(), rows: out });
    return { at: Date.now(), rows: out };
  }),
  'model.leagueLast': (app) => app.db.kv(`league:${defaultFormat(app.db)}`, null),
  'gov.get': (app) => ({ cfg: app.gov.cfg, now: app.gov.read(), history: app.gov.history, presets: PRESETS }),
  'gov.set': (app, p) => app.gov.set(p),
  'data.backup': (app) => ({ file: app.db.backup() }),
  'data.info': (app) => ({ dir: DATA, size: fs.statSync(app.db.file).size, backups: fs.readdirSync(path.join(path.dirname(app.db.file), 'backups')).filter((x) => x.endsWith('.sqlite')).sort().reverse(), counts: { teams: app.db.get('SELECT COUNT(*) n FROM teams')!.n, metaTeams: app.db.get('SELECT COUNT(*) n FROM meta_teams')!.n, candidates: app.db.get('SELECT COUNT(*) n FROM candidates')!.n, plans: app.db.get('SELECT COUNT(*) n FROM plans')!.n } }),
  'data.export': (app) => ({ json: JSON.stringify({ app: 'xtrabattle', v: 1, at: Date.now(), teams: listTeams(app.db).map((t) => ({ name: t.name, format: t.format, notes: t.notes, team: t.team, constraints: t.constraints, tactics: readTactics(t.tactics), versions: app.db.all('SELECT label, source, team, stats, created FROM versions WHERE team_id=? ORDER BY id', t.id).map((v) => ({ ...v, team: JSON.parse(v.team) })) })) }) }),
  'data.import': (app, p) => { const j = JSON.parse(str(p.json, tx`File`, 40_000_000)); const list = j.app === 'xtrabattle' ? j.teams ?? [j] : null; if (!Array.isArray(list)) throw new Error(tx`This is not a backup from this program.`); return { ids: list.map((t: any) => createTeam(app.db, String(t.name ?? 'Import'), String(t.format), teamIn(t.team, t.format), 'import', t.constraints, t.tactics)) }; },
};
