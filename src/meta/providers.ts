// Permitted public sources. A provider either returns checked rows or throws;
// nothing it returns can replace good data with an empty result.
import { loadFormat, pointsUsed, type FormatData } from '../core/formats.ts';
import { toID } from '../core/ps.ts';
import { importTeam, speciesKey, teamHash } from '../core/team.ts';
import { STATS, type PSet, type Spread, type Team } from '../core/types.ts';
import { hash32 } from '../core/rng.ts';
import { unzip, zip, type Store } from '../core/db.ts';

const UA = { 'user-agent': 'Mozilla/5.0 (generic research client)', accept: '*/*' };
export const RETRY = { wait: 1500 };
async function get(url: string, ms = 30000): Promise<Response> {
  for (let k = 0; ; k++) {
    let r: Response | null = null;
    try { r = await fetch(url, { headers: UA, signal: AbortSignal.timeout(ms) }); } catch (e) { if (k >= 2) throw e; }
    if (r?.ok) return r;
    if (r && (r.status < 500 && r.status !== 429 || k >= 2)) throw Object.assign(new Error(`HTTP ${r.status} von ${new URL(url).host}`), { status: r.status });
    await new Promise((x) => setTimeout(x, RETRY.wait * (k + 1)));
  }
}
async function mapLimit<T, R>(xs: T[], n: number, f: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(xs.length);
  let k = 0;
  await Promise.all(Array.from({ length: Math.min(n, xs.length) }, async () => { while (k < xs.length) { const i = k++; out[i] = await f(xs[i]); } }));
  return out;
}

// ---- Smogon usage: Stat Point spreads -------------------------------------

export interface Prior { format: string; month: string; regulation: string | null; mons: Record<string, { usage: number; raw: number; spreads: [string, Spread, number][]; items: [string, number][]; moves: [string, number][]; abilities: [string, number][]; mates: [string, number][] }> }

const FALLBACK: Record<string, string[]> = { gen9championsvgc2026regmd: ['gen9championsvgc2026regmc', 'gen9championsvgc2026regmb'], gen9championsbssregmd: ['gen9championsbssregmc', 'gen9championsbssregmb'] };

function parseChaos(f: FormatData, j: any): Prior['mons'] {
  const mons: Prior['mons'] = {};
  for (const [name, d] of Object.entries<any>(j.data ?? {})) {
    const s = f.dex.species.get(name);
    if (!s.exists || d['Raw count'] < 5) continue;
    const top = (o: any, k: number, conv: (x: string) => string): [string, number][] => {
      const t = Object.values<number>(o ?? {}).reduce((a, b) => a + Math.max(0, b), 0) || 1;
      return Object.entries<number>(o ?? {}).filter((x) => x[1] > 0 && x[0]).sort((a, b) => b[1] - a[1]).slice(0, k).map(([n, v]) => [conv(n) || n, v / t]);
    };
    const spreads = top(d.Spreads, 24, (x) => x).map(([k, w]): [string, Spread, number] | null => {
      const [nature, v] = k.split(':');
      const n = (v ?? '').split('/').map(Number);
      if (n.length !== 6 || n.some((x) => !(x >= 0 && x <= f.profile.maxPerStat)) || n.reduce((a, b) => a + b, 0) > f.profile.totalPoints) return null;
      return [nature, Object.fromEntries(STATS.map((s2, i) => [s2, n[i]])) as Spread, w];
    }).filter((x) => x !== null);
    const abil = Object.values<number>(d.Abilities ?? {}).reduce((a, b) => a + b, 0) || 1;
    mons[s.isMega ? toID(s.baseSpecies) : s.id] = {
      usage: d.usage ?? 0, raw: d['Raw count'], spreads, items: top(d.Items, 12, (x) => f.dex.items.get(x).name), abilities: top(d.Abilities, 4, (x) => f.dex.abilities.get(x).name),
      moves: Object.entries<number>(d.Moves ?? {}).filter((x) => x[0]).sort((a, b) => b[1] - a[1]).slice(0, 20).map(([m, v]) => [f.dex.moves.get(m).name, v / abil]),
      mates: top(d.Teammates, 16, (x) => f.dex.species.get(x).name),
    };
  }
  return mons;
}

export async function updateSmogon(db: Store, format: string): Promise<{ rows: number; note: string }> {
  const f = loadFormat(format);
  const index = await (await get('https://www.smogon.com/stats/')).text();
  const months = [...new Set([...index.matchAll(/href="(\d{4}-\d{2})\/"/g)].map((m) => m[1]))].sort().reverse().slice(0, 5);
  if (!months.length) throw new Error('Keine Monatsliste gefunden');
  for (const id of [format, ...(FALLBACK[format] ?? [])]) {
    for (const m of months) {
      for (const cut of [1760, 1630, 1500, 0]) {
        let j: any;
        try { j = await (await get(`https://www.smogon.com/stats/${m}/chaos/${id}-${cut}.json`, 60000)).json(); } catch (e: any) { if (e.status === 404) break; throw e; }
        const mons = parseChaos(f, j);
        const n = Object.keys(mons).length;
        if (n < 40 && cut) continue;
        if (n < 10) break;
        const prior: Prior = { format: id, month: m, regulation: loadFormat(id).profile.regulation, mons };
        db.run('INSERT INTO usage_prior VALUES(?,?,?,?,?) ON CONFLICT(format) DO UPDATE SET source_format=excluded.source_format, month=excluded.month, data=excluded.data, created=excluded.created', format, id, m, zip(prior), Date.now());
        priors.delete(format);
        return { rows: n, note: id === format ? `${m}, ab Wertung ${cut}` : `Für diese Regulation gibt es noch keine Statistik. Verteilungen stammen aus Regulation ${prior.regulation}, ${m}.` };
      }
    }
  }
  throw new Error('Keine passende Statistik gefunden');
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
export function guessPoints(f: FormatData, prior: Prior | null, s: Pick<PSet, 'species' | 'nature' | 'moves'>, key: string): Spread {
  const fit = prior?.mons[toID(s.species)]?.spreads.filter((x) => x[0] === s.nature && pointsUsed(x[1]) > f.profile.totalPoints * 0.8) ?? [];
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

export async function updateLimitless(db: Store, format: string): Promise<{ rows: number; note: string }> {
  const f = loadFormat(format);
  if (f.profile.gameType !== 'doubles' || !f.profile.regulation) throw new Error('Für dieses Format gibt es dort keine Turnierlisten');
  const code = f.profile.regulation;
  const base = 'https://play.limitlesstcg.com/api/tournaments';
  const list: any[] = await (await get(`${base}?game=VGC&format=${encodeURIComponent(code)}&limit=200`)).json();
  if (!Array.isArray(list) || !list.length) throw new Error(`Keine Turniere für Regulation ${code}`);
  const known = new Set(db.kv<string[]>(`limitless:${format}`, []));
  // A tournament is final three days after its date; until then it is re-read.
  const todo = list.filter((t) => !known.has(t.id));
  const prior = getPrior(db, format);
  const why = new Map<string, number>();
  let good = 0;
  const res = await mapLimit(todo, 4, async (t) => ({ t, s: await (await get(`${base}/${t.id}/standings`)).json() as any[] }));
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
  if (!total) throw new Error('Keine gültigen Teamlisten gefunden');
  const rejected = [...why.values()].reduce((a, b) => a + b, 0);
  return { rows: total, note: `${list.length} Turniere, ${good} Teams neu gelesen, ${rejected} ungültige Listen verworfen` };
}

// ---- Showdown replays: rated games with open team sheets -------------------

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

export async function updateReplays(db: Store, format: string): Promise<{ rows: number; note: string }> {
  const f = loadFormat(format);
  const base = 'https://replay.pokemonshowdown.com';
  const prior = getPrior(db, format);
  let fresh = 0, sheets = 0;
  for (const [id, pages] of [[`${format}bo3`, 5], [format, 2]] as [string, number][]) {
    const rows: any[] = [];
    for (const sort of ['&sort=rating', '']) {
      let before = '';
      for (let p = 0; p < pages; p++) {
        const r: any[] = await (await get(`${base}/search.json?format=${id}${sort}${before}`)).json().catch(() => []);
        if (!Array.isArray(r) || !r.length) break;
        rows.push(...r);
        if (sort || r.length < 51) break;
        before = `&before=${r[r.length - 1].uploadtime}`;
      }
    }
    const uniq = [...new Map(rows.map((r) => [r.id, r])).values()].filter((r) => !db.get('SELECT 1 FROM ladder WHERE ref=?', `${r.id}:p1`)).slice(0, 220);
    const logs = await mapLimit(uniq, 5, async (r) => { try { return { r, log: await (await get(`${base}/${r.id}.log`)).text() }; } catch { return null; } });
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
            const key = team.map((m) => [m.species, m.item, ...[...m.moves].sort()].join()).sort().join();
            for (const m of team) { delete m.name; if (pointsUsed(m.points) < f.profile.totalPoints * 0.5) m.points = guessPoints(f, prior, m, key); }
            if (f.validate(team).length) continue;
            // One row per team, not per game of it.
            const ref = `replay:${teamHash(team)}`;
            const old = db.get('SELECT wins, losses, rating FROM meta_teams WHERE ref=?', ref);
            insertTeam(db, ref, format, 'replay', team, { event: 'Showdown-Rangliste (Best of 3)', date, wins: (old?.wins ?? 0) + (won === 1 ? 1 : 0), losses: (old?.losses ?? 0) + (won === 0 ? 1 : 0), rating: Math.max(old?.rating ?? 0, rating ?? 0) || null });
            sheets++;
          } catch { /* a sheet with unknown entries is not usable */ }
        }
      }
    });
  }
  const n = db.get('SELECT COUNT(*) n FROM ladder WHERE format=?', format)!.n;
  if (!n) throw new Error('Keine Replays gefunden');
  return { rows: n, note: `${fresh} Teamvorschauen neu, davon ${sheets} mit offenem Teambogen` };
}

export const PROVIDERS = [
  { id: 'smogon', label: 'Smogon-Statistik', url: 'https://www.smogon.com/stats/', run: updateSmogon },
  { id: 'limitless', label: 'Limitless-Turniere', url: 'https://play.limitlesstcg.com/', run: updateLimitless },
  { id: 'replay', label: 'Showdown-Replays', url: 'https://replay.pokemonshowdown.com/', run: updateReplays },
];

export async function updateMeta(db: Store, format: string, only?: string): Promise<{ id: string; ok: boolean; note: string }[]> {
  const out: { id: string; ok: boolean; note: string }[] = [];
  // Smogon first: its spreads fill in the lists that follow.
  for (const p of PROVIDERS) {
    if (only && p.id !== only) continue;
    const now = Date.now();
    db.run(`INSERT INTO sources(id, format, label, url, last_try) VALUES(?,?,?,?,?) ON CONFLICT(id, format) DO UPDATE SET last_try=excluded.last_try`, p.id, format, p.label, p.url, now);
    try {
      const r = await p.run(db, format);
      db.run('UPDATE sources SET ok=1, last_ok=?, rows=?, note=? WHERE id=? AND format=?', now, r.rows, r.note, p.id, format);
      out.push({ id: p.id, ok: true, note: r.note });
    } catch (e) {
      db.run('UPDATE sources SET ok=0, note=? WHERE id=? AND format=?', (e as Error).message.slice(0, 300), p.id, format);
      out.push({ id: p.id, ok: false, note: (e as Error).message });
    }
  }
  return out;
}
