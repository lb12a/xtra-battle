// Permitted public sources. A provider either returns checked rows or throws;
// nothing it returns can replace good data with an empty result.
import { tx } from '../core/i18n.ts';
import { loadFormat, pointsUsed, type FormatData } from '../core/formats.ts';
import { toID } from '../core/ps.ts';
import { importTeam, speciesKey, teamHash } from '../core/team.ts';
import { STATS, type PSet, type Spread, type Team } from '../core/types.ts';
import { hash32 } from '../core/rng.ts';
import { unzip, zip, type Store } from '../core/db.ts';

const UA = { 'user-agent': 'open-source team analysis client', accept: '*/*' };
export const RETRY = { wait: 1500 };
async function get(url: string, ms = 30000): Promise<Response> {
  for (let k = 0; ; k++) {
    let r: Response | null = null;
    try { r = await fetch(url, { headers: UA, signal: AbortSignal.timeout(ms) }); } catch (e) { if (k >= 2) throw e; }
    if (r?.ok) return r;
    if (r && (r.status < 500 && r.status !== 429 || k >= 2)) throw Object.assign(new Error(tx`HTTP ${r.status} from ${new URL(url).host}`), { status: r.status });
    await new Promise((x) => setTimeout(x, RETRY.wait * (k + 1)));
  }
}
export type Tick = (p: number) => void;
/** Text of a large answer. Smogon sends no length; its lists are about 12 MB. */
async function body(r: Response, tick: Tick): Promise<string> {
  if (!r.body) return r.text();
  const parts: Uint8Array[] = []; let n = 0;
  for await (const x of r.body as any) { parts.push(x); n += x.length; tick(Math.min(1, n / 12e6)); }
  return Buffer.concat(parts).toString('utf8');
}
async function mapLimit<T, R>(xs: T[], n: number, f: (x: T) => Promise<R>, tick?: Tick): Promise<R[]> {
  const out: R[] = new Array(xs.length);
  let k = 0, done = 0;
  await Promise.all(Array.from({ length: Math.min(n, xs.length) }, async () => { while (k < xs.length) { const i = k++; out[i] = await f(xs[i]); tick?.(++done / xs.length); } }));
  return out;
}

// ---- Smogon usage: Stat Point spreads -------------------------------------

type SpreadShare = [string, Spread, number];
export interface Prior { cut?: number; format: string; month: string; regulation: string | null; mons: Record<string, { usage: number; raw: number; spreads: SpreadShare[]; forms?: Record<string, SpreadShare[]>; items: [string, number][]; moves: [string, number][]; abilities: [string, number][]; mates: [string, number][] }> }

const FALLBACK: Record<string, string[]> = { gen9championsvgc2026regmd: ['gen9championsvgc2026regmc', 'gen9championsvgc2026regmb'], gen9championsbssregmd: ['gen9championsbssregmc', 'gen9championsbssregmb'] };

/** Smogon lists a Pokémon and its Mega forms apart. A team sheet knows only the
 *  Pokémon and its stone, so the entries are added up; the spreads are also
 *  kept per form, because a Mega often invests differently. */
export function parseChaos(f: FormatData, j: any): Prior['mons'] {
  const groups = new Map<string, [string, any][]>();
  for (const [name, d] of Object.entries<any>(j.data ?? {})) {
    const s = f.dex.species.get(name);
    if (!s.exists || d['Raw count'] < 5) continue;
    const id = s.isMega ? toID(s.baseSpecies) : s.id;
    groups.set(id, [...(groups.get(id) ?? []), [s.id, d]]);
  }
  const sum = (o: any): number => Object.values<number>(o ?? {}).reduce((a, b) => a + Math.max(0, b), 0);
  const top = (os: any[], k: number, conv: (x: string) => string): [string, number][] => {
    const m = new Map<string, number>(), t = os.reduce((a, o) => a + sum(o), 0) || 1;
    for (const o of os) for (const [n, v] of Object.entries<number>(o ?? {})) if (v > 0 && n) { const x = conv(n) || n; m.set(x, (m.get(x) ?? 0) + v); }
    return [...m].sort((a, b) => b[1] - a[1]).slice(0, k).map(([n, v]) => [n, v / t]);
  };
  const spreads = (os: any[]): SpreadShare[] => top(os, 24, (x) => x).map(([k, w]): SpreadShare | null => {
    const [nature, v] = k.split(':');
    const n = (v ?? '').split('/').map(Number);
    if (n.length !== 6 || n.some((x) => !(x >= 0 && x <= f.profile.maxPerStat)) || n.reduce((a, b) => a + b, 0) > f.profile.totalPoints) return null;
    return [nature, Object.fromEntries(STATS.map((s, i) => [s, n[i]])) as Spread, w];
  }).filter((x) => x !== null);
  const mons: Prior['mons'] = {};
  for (const [id, forms] of groups) {
    const ds = forms.map((x) => x[1]), total = ds.reduce((a, d) => a + sum(d.Abilities), 0) || 1;
    const own = new Set(Object.values(f.dex.species.get(id).abilities).map(toID));
    mons[id] = {
      usage: ds.reduce((a, d) => a + (d.usage ?? 0), 0), raw: ds.reduce((a, d) => a + d['Raw count'], 0),
      spreads: spreads(ds.map((d) => d.Spreads)), forms: Object.fromEntries(forms.map(([k, d]) => [k, spreads([d.Spreads])])),
      items: top(ds.map((d) => d.Items), 12, (x) => f.dex.items.get(x).name),
      // A Mega's ability says nothing about the one it had before.
      abilities: top(ds.map((d) => Object.fromEntries(Object.entries(d.Abilities ?? {}).filter((x) => own.has(toID(x[0]))))), 4, (x) => f.dex.abilities.get(x).name),
      moves: top(ds.map((d) => d.Moves), 20, (x) => f.dex.moves.get(x).name).map(([m, v]) => [m, (v * ds.reduce((a, d) => a + sum(d.Moves), 0)) / total]),
      mates: top(ds.map((d) => d.Teammates), 16, (x) => f.dex.species.get(x).name),
    };
  }
  return mons;
}

/** Guessed Stat Points of stored teams follow the statistics they came from.
 *  Points that differ from the old guess were really published and stay. */
export function refillPoints(db: Store, f: FormatData, format: string, old: Prior | null, next: Prior): number {
  let n = 0;
  const same = (a: Spread, b: Spread) => STATS.every((k) => (a[k] ?? 0) === (b[k] ?? 0));
  for (const r of db.all("SELECT ref, source, team FROM meta_teams WHERE format=? AND source IN ('limitless','replay')", format)) {
    const team = JSON.parse(r.team) as Team, key = r.source === 'replay' ? sheetKey(team) : r.ref;
    let changed = false;
    for (const m of team) {
      if (!same(m.points, guessPoints(f, old, m, key))) continue;
      const p = guessPoints(f, next, m, key);
      if (!same(m.points, p)) { m.points = p; changed = true; }
    }
    if (!changed || f.validate(team).length) continue;
    db.run('UPDATE OR REPLACE meta_teams SET ref=?, hash=?, team=? WHERE ref=?', r.source === 'replay' ? `replay:${teamHash(team)}` : r.ref, teamHash(team), JSON.stringify(team), r.ref);
    n++;
  }
  return n;
}

export async function updateSmogon(db: Store, format: string, tick?: Tick): Promise<{ rows: number; note: string }> {
  const f = loadFormat(format);
  // How many lists must be tried is open, so every answer covers part of the rest.
  let asked = 0; const step = (): void => tick?.(1 - 0.75 ** ++asked), have = getPrior(db, format);
  const note = (p: Prior): string => p.format === format ? tx`${p.month}, from rating ${p.cut!}` : tx`No statistics for this regulation yet. Spreads come from Regulation ${p.regulation}, ${p.month}.`;
  const index = await (await get('https://www.smogon.com/stats/')).text(); step();
  const months = [...new Set([...index.matchAll(/href="(\d{4}-\d{2})\/"/g)].map((m) => m[1]))].sort().reverse().slice(0, 5);
  if (!months.length) throw new Error(tx`No monthly list found`);
  for (const id of [format, ...(FALLBACK[format] ?? [])]) {
    for (const m of months) {
      // A month never changes once it is out, so the large file is loaded once.
      if (have?.cut !== undefined && have.format === id && have.month === m) return { rows: Object.keys(have.mons).length, note: note(have) };
      for (const cut of [1760, 1630, 1500, 0]) {
        let j: any;
        try { j = JSON.parse(await body(await get(`https://www.smogon.com/stats/${m}/chaos/${id}-${cut}.json`, 60000), (x) => tick?.(1 - 0.75 ** asked * (1 - 0.98 * x)))); } catch (e: any) { if (e.status === 404) { step(); break; } throw e; }
        const mons = parseChaos(f, j);
        const n = Object.keys(mons).length;
        if (n < 40 && cut) continue;
        if (n < 10) break;
        const prior: Prior = { format: id, month: m, cut, regulation: loadFormat(id).profile.regulation, mons };
        const old = getPrior(db, format);
        db.tx(() => {
          db.run('INSERT INTO usage_prior VALUES(?,?,?,?,?) ON CONFLICT(format) DO UPDATE SET source_format=excluded.source_format, month=excluded.month, data=excluded.data, created=excluded.created', format, id, m, zip(prior), Date.now());
          refillPoints(db, f, format, old, prior);
        });
        priors.delete(format);
        return { rows: n, note: note(prior) };
      }
    }
  }
  throw new Error(tx`No matching statistics found`);
}

const priors = new Map<string, Prior | null>();
export function getPrior(db: Store, format: string): Prior | null {
  if (!priors.has(format)) {
    const r = db.get('SELECT data FROM usage_prior WHERE format=?', format);
    priors.set(format, r ? unzip<Prior>(r.data) : null);
  }
  return priors.get(format)!;
}

/** Public lists leave Stat Points out: take a common spread for the same
 *  Pokémon and nature, else one that fits the set. Stable per `key`. */
export function guessPoints(f: FormatData, prior: Prior | null, s: Pick<PSet, 'species' | 'nature' | 'moves' | 'item'>, key: string): Spread {
  const known = prior?.mons[toID(s.species)], form = f.megaStones.get(s.item)?.find((x) => x.user === s.species)?.mega ?? s.species;
  const fits = (list: SpreadShare[] | undefined) => (list ?? []).filter((x) => x[0] === s.nature && pointsUsed(x[1]) > f.profile.totalPoints * 0.8);
  const own = fits(known?.forms?.[toID(form)]), fit = own.length ? own : fits(known?.spreads);
  let r = (hash32(`${key}${s.species}`) / 2 ** 32) * fit.reduce((t, x) => t + x[2], 0);
  for (const x of fit) { r -= x[2]; if (r <= 0) return { ...x[1] }; }
  const n = f.natures.find((x) => x.name === s.nature);
  const cat = { Physical: 0, Special: 0, Status: 0 } as Record<string, number>;
  for (const m of s.moves) cat[f.dex.moves.get(m).category]++;
  const off = n?.plus === 'atk' || n?.plus === 'spa' ? n.plus : cat.Physical >= cat.Special ? 'atk' : 'spa';
  const max = f.profile.maxPerStat, rest = f.profile.totalPoints - 2 * max;
  const out: Spread = { hp: 0, atk: 0, def: 0, spa: 0, spd: 0, spe: 0 };
  const attackers = cat.Physical + cat.Special >= 2;
  const first = attackers ? off : 'hp';
  const second = n?.plus === 'spe' || (attackers && n?.minus !== 'spe' && f.dex.species.get(s.species).baseStats.spe >= 80) ? 'spe' : attackers ? 'hp' : n?.plus === 'spd' ? 'spd' : 'def';
  out[first] = max; out[second] = max;
  out[out.hp ? (second === 'def' ? 'spd' : 'def') : 'hp'] = rest;
  return out;
}

// ---- Limitless: tournament team lists --------------------------------------

const insertTeam = (db: Store, ref: string, format: string, source: string, team: Team, x: { event?: string; date: number; placing?: number | null; players?: number; wins?: number; losses?: number; rating?: number | null }): void => {
  db.run(`INSERT INTO meta_teams VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,0) ON CONFLICT(ref) DO UPDATE SET hash=excluded.hash, team=excluded.team, species=excluded.species, placing=excluded.placing, wins=excluded.wins, losses=excluded.losses, rating=excluded.rating`,
    ref, format, source, teamHash(team), speciesKey(team), JSON.stringify(team), x.event ?? '', x.date, x.placing ?? null, x.players ?? null, x.wins ?? null, x.losses ?? null, x.rating ?? null);
};

export async function updateLimitless(db: Store, format: string, tick?: Tick): Promise<{ rows: number; note: string }> {
  const f = loadFormat(format);
  if (f.profile.gameType !== 'doubles' || !f.profile.regulation) throw new Error(tx`This source has no tournament lists for this format`);
  const code = f.profile.regulation;
  const base = 'https://play.limitlesstcg.com/api/tournaments';
  const list: any[] = await (await get(`${base}?game=VGC&format=${encodeURIComponent(code)}&limit=200`)).json();
  if (!Array.isArray(list) || !list.length) throw new Error(tx`No tournaments for Regulation ${code}`);
  const known = new Set(db.kv<string[]>(`limitless:${format}`, []));
  // A tournament is final three days after its date; until then it is re-read.
  const todo = list.filter((t) => !known.has(t.id));
  const prior = getPrior(db, format);
  const why = new Map<string, number>();
  let good = 0;
  const res = await mapLimit(todo, 4, async (t) => ({ t, s: await (await get(`${base}/${t.id}/standings`)).json() as any[] }), tick);
  db.tx(() => {
    for (const { t, s } of res) {
      const date = Date.parse(t.date) || Date.now();
      for (const p of Array.isArray(s) ? s : []) {
        if (p.decklist?.length !== f.profile.teamSize) continue;
        const ref = `limitless:${t.id}:${hash32(String(p.player ?? p.name)).toString(36)}`;
        try {
          const r = importTeam(JSON.stringify(p.decklist.map((d: any) => ({ species: d.id || d.name, item: d.item, ability: d.ability, moves: d.attacks, nature: d.nature ?? 'Serious' }))), format);
          for (const m of r.team) m.points = guessPoints(f, prior, m, ref);
          const bad = f.validate(r.team);
          if (bad.length) { why.set(bad[0], (why.get(bad[0]) ?? 0) + 1); continue; }
          insertTeam(db, ref, format, 'limitless', r.team, { event: String(t.name ?? '').slice(0, 90), date, placing: p.placing, players: t.players ?? s.length, wins: p.record?.wins, losses: p.record?.losses });
          good++;
        } catch (e) { why.set((e as Error).message, (why.get((e as Error).message) ?? 0) + 1); }
      }
      if (Date.now() - date > 3 * 864e5) known.add(t.id);
    }
    db.setKv(`limitless:${format}`, [...known]);
  });
  const total = db.get('SELECT COUNT(*) n FROM meta_teams WHERE format=? AND source=?', format, 'limitless')!.n;
  if (!total) throw new Error(tx`No valid team lists found`);
  const rejected = [...why.values()].reduce((a, b) => a + b, 0);
  return { rows: total, note: tx`${list.length} tournaments, ${good} new teams read, ${rejected} invalid lists skipped` };
}

// ---- Showdown replays: rated games with open team sheets -------------------

const sheetKey = (team: Team): string => team.map((m) => [m.species, m.item, ...[...m.moves].sort()].join()).sort().join();

function sides(log: string): { team: Record<string, string>; poke: Record<string, string[]>; rating: Record<string, number | null>; winner: string | null } {
  const team: Record<string, string> = {}, poke: Record<string, string[]> = { p1: [], p2: [] }, names: Record<string, string> = {}, rating: Record<string, number | null> = {};
  let winner: string | null = null;
  for (const l of log.split('\n')) {
    const p = l.split('|');
    if (p[1] === 'showteam') team[p[2]] = p.slice(3).join('|');
    else if (p[1] === 'poke') poke[p[2]]?.push(p[3].split(',')[0].replace(/-\*$/, ''));
    else if (p[1] === 'player' && p[3]) { names[p[2]] = p[3]; if (p[5]) rating[p[2]] = Number(p[5]) || null; } else if (p[1] === 'win') winner = Object.keys(names).find((k) => names[k] === p[2]) ?? null;
  }
  return { team, poke, rating, winner };
}

export async function updateReplays(db: Store, format: string, tick?: Tick): Promise<{ rows: number; note: string }> {
  const f = loadFormat(format);
  const base = 'https://replay.pokemonshowdown.com';
  const prior = getPrior(db, format);
  let fresh = 0, sheets = 0;
  // Without tournament lists the ladder is all there is: read more of it.
  const only = !db.get("SELECT 1 FROM meta_teams WHERE format=? AND source='limitless' LIMIT 1", format);
  for (const [id, pages, from, share] of [[`${format}bo3`, 5, 0, 0.6], [format, only ? 10 : 2, 0.6, 0.4]] as [string, number, number, number][]) {
    let asked = 0;
    const rows: any[] = [];
    for (const sort of ['&sort=rating', '']) {
      let before = '';
      for (let p = 0; p < pages; p++) {
        const r: any[] = await (await get(`${base}/search.json?format=${id}${sort}${before}`)).json().catch(() => []);
        tick?.(from + share * 0.2 * Math.min(1, ++asked / (pages + 1)));
        if (!Array.isArray(r) || !r.length) break;
        rows.push(...r);
        if (sort || r.length < 51) break;
        before = `&before=${r[r.length - 1].uploadtime}`;
      }
    }
    const uniq = [...new Map(rows.map((r) => [r.id, r])).values()].filter((r) => !db.get('SELECT 1 FROM ladder WHERE ref=?', `${r.id}:p1`)).slice(0, only ? 500 : 220);
    const logs = await mapLimit(uniq, 5, async (r) => { try { return { r, log: await (await get(`${base}/${r.id}.log`)).text() }; } catch { return null; } }, (x) => tick?.(from + share * (0.2 + 0.8 * x)));
    db.tx(() => {
      for (const x of logs) {
        if (!x) continue;
        const s = sides(x.log);
        const date = x.r.uploadtime * 1000;
        for (const p of ['p1', 'p2']) {
          if (s.poke[p].length !== f.profile.teamSize) continue;
          const names = s.poke[p].map((n) => { const sp = f.dex.species.get(n); return sp.exists ? toID(sp.battleOnly ? sp.baseSpecies : sp.name) : toID(n); });
          const rating = s.rating[p] ?? x.r.rating ?? null, won = s.winner ? Number(s.winner === p) : null;
          db.run('INSERT OR IGNORE INTO ladder VALUES(?,?,?,?,?,?)', `${x.r.id}:${p}`, format, date, rating, names.sort().join('+'), won);
          fresh++;
          if (!s.team[p]) continue;
          try {
            const team = importTeam(s.team[p], format).team;
            const key = sheetKey(team);
            for (const m of team) { delete m.name; m.nature ||= 'Serious'; if (pointsUsed(m.points) < f.profile.totalPoints * 0.5) m.points = guessPoints(f, prior, m, key); }
            if (f.validate(team).length) continue;
            // One row per team, not per game of it.
            const ref = `replay:${teamHash(team)}`;
            const old = db.get('SELECT wins, losses, rating FROM meta_teams WHERE ref=?', ref);
            insertTeam(db, ref, format, 'replay', team, { event: tx`Showdown ladder (best of 3)`, date, wins: (old?.wins ?? 0) + (won === 1 ? 1 : 0), losses: (old?.losses ?? 0) + (won === 0 ? 1 : 0), rating: Math.max(old?.rating ?? 0, rating ?? 0) || null });
            sheets++;
          } catch { /* a sheet with unknown entries is not usable */ }
        }
      }
    });
  }
  const n = db.get('SELECT COUNT(*) n FROM ladder WHERE format=?', format)!.n;
  if (!n) throw new Error(tx`No replays found`);
  return { rows: n, note: tx`${fresh} new team previews, ${sheets} of them with open team sheets` };
}

export const PROVIDERS = [
  { id: 'smogon', label: 'Smogon statistics', url: 'https://www.smogon.com/stats/', share: 0.3, run: updateSmogon },
  { id: 'limitless', label: 'Limitless tournaments', url: 'https://play.limitlesstcg.com/', share: 0.2, run: updateLimitless },
  { id: 'replay', label: 'Showdown replays', url: 'https://replay.pokemonshowdown.com/', share: 0.5, run: updateReplays },
];

export async function updateMeta(db: Store, format: string, only?: string, tick: (p: number, what: string) => void = () => {}): Promise<{ id: string; ok: boolean; note: string }[]> {
  const out: { id: string; ok: boolean; note: string }[] = [];
  // Smogon first: its spreads fill in the lists that follow.
  for (const p of PROVIDERS) {
    if (only && p.id !== only) continue;
    const now = Date.now();
    db.run(`INSERT INTO sources(id, format, label, url, last_try) VALUES(?,?,?,?,?) ON CONFLICT(id, format) DO UPDATE SET last_try=excluded.last_try`, p.id, format, p.label, p.url, now);
    try {
      const at = PROVIDERS.slice(0, PROVIDERS.indexOf(p)).reduce((a, x) => a + x.share, 0);
      tick(at, p.label);
      const r = await p.run(db, format, (x) => tick(at + x * p.share, p.label));
      db.run('UPDATE sources SET ok=1, last_ok=?, rows=?, note=? WHERE id=? AND format=?', now, r.rows, r.note, p.id, format);
      out.push({ id: p.id, ok: true, note: r.note });
    } catch (e) {
      db.run('UPDATE sources SET ok=0, note=? WHERE id=? AND format=?', (e as Error).message.slice(0, 300), p.id, format);
      out.push({ id: p.id, ok: false, note: (e as Error).message });
    }
  }
  return out;
}
