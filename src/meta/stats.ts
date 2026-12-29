// Everything the metagame views and the optimiser read from stored teams.
import type { Store } from '../core/db.ts';
import { loadFormat } from '../core/formats.ts';
import { toID } from '../core/ps.ts';
import type { PSet, Team } from '../core/types.ts';
import { archetype } from './archetype.ts';

export interface MetaTeam { ref: string; source: 'limitless' | 'replay' | 'ladder'; hash: string; species: string; team: Team; event: string; date: number; placing: number | null; players: number | null; wins: number; losses: number; rating: number | null; archetype: string; quality: number }

const DAY = 864e5;
const cache = new Map<string, { stamp: string; teams: MetaTeam[] }>();

/** How much a team list says about strong play: recent, well placed, good record. */
function quality(t: Omit<MetaTeam, 'quality'>, now: number): number {
  const age = Math.max(0, now - t.date) / DAY;
  const record = (t.wins + 2) / (t.wins + t.losses + 4);
  const place = t.placing && t.players ? 1 + 1.5 * Math.max(0, 1 - Math.log2(t.placing) / Math.log2(Math.max(4, t.players))) : 1;
  const size = t.players ? Math.min(1.5, 0.6 + Math.log10(Math.max(4, t.players)) / 3) : 1;
  const ladder = t.rating ? Math.min(2, Math.max(0.4, (t.rating - 1000) / 500)) : 1;
  return 0.5 ** (age / 45) * (record * 2) ** 1.5 * place * size * ladder;
}

export function metaTeams(db: Store, format: string): MetaTeam[] {
  const g = db.get('SELECT COUNT(*) n, MAX(date) d, TOTAL(wins) w FROM meta_teams WHERE format=?', format)!;
  const stamp = `${g.n}:${g.d}:${g.w}`;
  const hit = cache.get(format);
  if (hit?.stamp === stamp) return hit.teams;
  const f = loadFormat(format);
  const now = Date.now();
  const teams = db.all('SELECT * FROM meta_teams WHERE format=?', format).map((r) => {
    const team = JSON.parse(r.team) as Team;
    const t = { ref: r.ref, source: r.source, hash: r.hash, species: r.species, team, event: r.event, date: r.date, placing: r.placing, players: r.players, wins: r.wins ?? 0, losses: r.losses ?? 0, rating: r.rating, archetype: archetype(f, team) };
    return { ...t, quality: quality(t, now) };
  });
  cache.set(format, { stamp, teams });
  return teams;
}

type Count = [string, number];
export interface SpeciesStat {
  id: string; name: string; types: string[]; usage: number; tournament: number; ladder: number | null; games: number; winrate: number | null; trend: number | null; teams: number;
  items: Count[]; abilities: Count[]; moves: Count[]; natures: Count[]; mates: [string, number, number][];
}

const share = (m: Map<string, number>, total: number, k: number): Count[] => [...m].sort((a, b) => b[1] - a[1]).slice(0, k).map(([n, v]) => [n, v / total]);
const add = (m: Map<string, number>, k: string, v: number): void => { m.set(k, (m.get(k) ?? 0) + v); };

export interface MetaReport {
  /** Teams whose sets were filled in from usage statistics. */
  completed: number;
  teams: number; tournaments: number; ladderTeams: number; from: number | null; to: number | null;
  species: SpeciesStat[]; archetypes: { name: string; share: number; teams: number; winrate: number | null; games: number }[];
  cores: { species: string[]; count: number; share: number; lift: number; winrate: number | null; games: number }[];
}

const reports = new Map<string, { stamp: string; report: MetaReport }>();

export function metaReport(db: Store, format: string): MetaReport {
  const f = loadFormat(format);
  const list = metaTeams(db, format);
  const lad = db.all('SELECT species, won, date FROM ladder WHERE format=?', format);
  const stamp = `${list.length}:${lad.length}:${list.reduce((a, t) => a + t.wins, 0)}`;
  const hit = reports.get(format);
  if (hit?.stamp === stamp) return hit.report;
  const W = list.reduce((a, t) => a + t.quality, 0) || 1;
  const tour = list.filter((t) => t.source === 'limitless');
  const last = Math.max(0, ...tour.map((t) => t.date));
  // The last fourteen days against everything before. A young format has too
  // little before: then its later teams against its earlier ones.
  const days = tour.map((t) => t.date).sort((a, b) => a - b), fits = (c: number) => { const o = days.filter((d) => d <= c).length; return o >= 40 && days.length - o >= 40; };
  const cut = [last - 14 * DAY, days[Math.floor(days.length / 2) - 1] ?? 0, (days[Math.floor(days.length / 2)] ?? 0) - 1].find(fits) ?? 0;
  const young = tour.filter((t) => t.date > cut), old = tour.filter((t) => t.date <= cut);
  const ladder = new Map<string, number>();
  for (const l of lad) for (const s of l.species.split('+')) add(ladder, s, 1);
  type Acc = { w: number; n: number; t: number; win: number; loss: number; y: number; o: number; items: Map<string, number>; ab: Map<string, number>; mv: Map<string, number>; na: Map<string, number>; mates: Map<string, number> };
  const acc = new Map<string, Acc>();
  const pairs = new Map<string, { n: number; win: number; loss: number }>();
  const arch = new Map<string, { w: number; n: number; win: number; loss: number }>();
  for (const t of list) {
    const ids = t.team.map((s) => toID(s.species));
    const a = arch.get(t.archetype) ?? { w: 0, n: 0, win: 0, loss: 0 };
    a.w += t.quality; a.n++; a.win += t.wins; a.loss += t.losses;
    arch.set(t.archetype, a);
    t.team.forEach((s, i) => {
      let x = acc.get(ids[i]);
      if (!x) acc.set(ids[i], (x = { w: 0, n: 0, t: 0, win: 0, loss: 0, y: 0, o: 0, items: new Map(), ab: new Map(), mv: new Map(), na: new Map(), mates: new Map() }));
      x.w += t.quality; x.n++; x.win += t.wins; x.loss += t.losses;
      if (t.source === 'limitless') x.t++;
      add(x.items, s.item, 1); add(x.ab, s.ability, 1); add(x.na, s.nature, 1);
      for (const m of s.moves) add(x.mv, m, 1);
      for (const o of ids) if (o !== ids[i]) add(x.mates, o, 1);
    });
    const so = [...ids].sort();
    for (let i = 0; i < so.length; i++) for (let j = i + 1; j < so.length; j++) {
      const k = `${so[i]}+${so[j]}`, p = pairs.get(k) ?? { n: 0, win: 0, loss: 0 };
      p.n++; p.win += t.wins; p.loss += t.losses;
      pairs.set(k, p);
    }
  }
  for (const t of young) for (const s of t.team) acc.get(toID(s.species))!.y++;
  for (const t of old) for (const s of t.team) acc.get(toID(s.species))!.o++;
  const N = list.length || 1;
  const name = (id: string) => f.dex.species.get(id).name;
  const rate = (w: number, l: number) => (w + l >= 20 ? w / (w + l) : null);
  const species = [...acc].map(([id, x]): SpeciesStat => ({
    id, name: name(id), types: f.dex.species.get(id).types, usage: x.w / W, tournament: tour.length ? x.t / tour.length : 0, ladder: lad.length ? (ladder.get(id) ?? 0) / lad.length : null,
    games: x.win + x.loss, winrate: rate(x.win, x.loss), trend: young.length >= 40 && old.length >= 40 ? x.y / young.length - x.o / old.length : null, teams: x.n,
    items: share(x.items, x.n, 8), abilities: share(x.ab, x.n, 4), moves: share(x.mv, x.n, 12), natures: share(x.na, x.n, 6),
    // Lift: how much more often two appear together than chance would have it.
    mates: [...x.mates].filter((m) => m[1] >= 3).map(([m, c]): [string, number, number] => [name(m), c / x.n, (c / x.n) / ((acc.get(m)!.n) / N)]).sort((a, b) => b[1] * Math.log(1 + b[2]) - a[1] * Math.log(1 + a[2])).slice(0, 10),
  })).sort((a, b) => b.usage - a.usage);
  const cores = [...pairs].filter((p) => p[1].n >= Math.max(5, N * 0.008)).map(([k, p]) => {
    const s = k.split('+');
    return { species: s.map(name), count: p.n, share: p.n / N, lift: (p.n / N) / ((acc.get(s[0])!.n / N) * (acc.get(s[1])!.n / N)), winrate: rate(p.win, p.loss), games: p.win + p.loss };
  }).sort((a, b) => b.share * Math.log(1 + b.lift) - a.share * Math.log(1 + a.lift)).slice(0, 60);
  const dates = list.map((t) => t.date);
  const report: MetaReport = {
    completed: list.filter((t) => t.source === 'ladder').length, teams: list.length, tournaments: new Set(tour.map((t) => t.ref.split(':')[1])).size, ladderTeams: lad.length, from: dates.length ? Math.min(...dates) : null, to: dates.length ? Math.max(...dates) : null,
    species, cores, archetypes: [...arch].map(([n, a]) => ({ name: n, share: a.w / W, teams: a.n, winrate: rate(a.win, a.loss), games: a.win + a.loss })).sort((a, b) => b.share - a.share),
  };
  reports.set(format, { stamp, report });
  return report;
}

/** Usage per calendar week, for one species or all archetypes. */
export function timeline(db: Store, format: string, species: string): { week: number; teams: number; share: number }[] {
  const id = toID(species), weeks = new Map<number, [number, number]>();
  for (const t of metaTeams(db, format)) {
    if (t.source !== 'limitless') continue;
    const w = Math.floor(t.date / (7 * DAY)) * 7 * DAY, x = weeks.get(w) ?? [0, 0];
    x[0]++;
    if (t.team.some((s) => toID(s.species) === id)) x[1]++;
    weeks.set(w, x);
  }
  return [...weeks].sort((a, b) => a[0] - b[0]).map(([week, [n, k]]) => ({ week, teams: n, share: k / n }));
}

export interface KnownSet { set: PSet; weight: number; count: number }
/** Distinct sets per species as played, most used first. */
export function setLibrary(db: Store, format: string): Map<string, KnownSet[]> {
  const out = new Map<string, Map<string, KnownSet>>();
  for (const t of metaTeams(db, format)) for (const s of t.team) {
    const id = toID(s.species), k = [s.item, s.ability, s.nature, ...[...s.moves].sort()].join('|');
    let m = out.get(id);
    if (!m) out.set(id, (m = new Map()));
    const x = m.get(k);
    if (x) { x.weight += t.quality; x.count++; } else m.set(k, { set: s, weight: t.quality, count: 1 });
  }
  return new Map([...out].map(([k, m]) => [k, [...m.values()].sort((a, b) => b.weight - a.weight).slice(0, 24)]));
}
