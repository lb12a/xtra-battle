// A plan for one matchup, from battles played for exactly this pairing.
// Every number is a count of finished simulations; every sentence is built
// from such a number.
import { loadFormat, megaOf } from '../core/formats.ts';
import { hash32 } from '../core/rng.ts';
import { pack } from '../core/team.ts';
import type { Team } from '../core/types.ts';
import type { AgentSpec, Engine, MatchupResult } from '../engine/client.ts';
import { archetype, ROLE_LABEL, setRoles } from '../meta/archetype.ts';
import { wilson } from '../opt/stats.ts';

/** "A mit X", "A mit Y" -> "A mit X oder Y" */
const byUser = (xs: string[]): string[] => { const m = new Map<string, string[]>(); for (const x of xs) { const [u, ...r] = x.split(' mit '); m.set(u, [...(m.get(u) ?? []), r.join(' mit ')]); } return [...m].map(([u, r]) => `${u} mit ${r.join(' oder ')}`); };
export interface Rate { rate: number; lo: number; hi: number; games: number }
export interface PlanRow { lead: string[]; back: string[]; ids: number[]; result: Rate; share?: number }
export interface Action { t: string; user?: string; move?: string; to?: string; target?: { foe: boolean; name: string } | null; mega?: boolean }
export interface Gameplan {
  format: string; games: number; agent: string; ms: number; created: number; mine: Team; foe: Team; foeType: string; myType: string;
  overall: Rate; verdict: string; best: PlanRow; alternatives: PlanRow[]; foePlans: PlanRow[];
  matrix: { own: number[][]; foe: number[][]; cells: Rate[][] };
  openings: { foeLead: string[]; share: number; result: Rate; value: number; me: { p: number; v: number; action: Action[] }[]; foe: { p: number; v: number; action: Action[] }[]; better: { lead: string[]; back: string[]; result: Rate } | null }[];
  threats: { foe: string; move: string; victims: string[]; perGame: number; oneHit: number }[];
  carriers: { name: string; dealt: number; kos: number; brought: number; survives: number; role: string }[];
  targets: { name: string; perGame: number; answers: string[] }[];
  damage: { from: string; move: string; to: string; mine: boolean; min: number; max: number; ko: number; hits: string }[];
  bo3: { independent: number; adapted: Rate; adaptedPlan: string[]; answer: PlanRow | null };
  rules: { when: string; then: string; why: string }[]; warnings: string[];
}

const cnt = (m: MatchupResult) => m.w + m.l + m.t;
const rate = (w: number, n: number): Rate => { const [lo, hi] = wilson(w, n); return { rate: n ? w / n : 0.5, lo, hi, games: n }; };
const of = (m: MatchupResult) => rate(m.w + m.t / 2, cnt(m));
const pc = (x: number) => `${Math.round(100 * x)} %`;
const list = (a: string[]) => (a.length < 2 ? a.join('') : `${a.slice(0, -1).join(', ')} und ${a[a.length - 1]}`);

export const say = (a: Action[]): string => a.filter((x) => x.t !== 'pass').map((x) => (x.t === 'switch' ? (x.user ? `${x.user} geht raus für ${x.to}` : `${x.to} kommt rein`) : `${x.user}${x.mega ? ' (Mega)' : ''}: ${x.move}${x.target ? ` auf ${x.target.name}` : ''}`)).join('; ');

export async function gameplan(e: Engine, format: string, mine: Team, foe: Team, o: { thorough?: boolean; tick?: (p: number, what: string) => void } = {}): Promise<Gameplan> {
  const f = loadFormat(format), t0 = Date.now(), k = o.thorough ? 3 : 1, tick = o.tick ?? (() => {});
  const teams = [pack(mine), pack(foe)], agent: AgentSpec = 'search+99x6', prio = 20;
  const seed = hash32(teams.join('/'));
  const names = (t: Team, ids: number[]) => ids.map((i) => t[i].species);
  const lead = f.profile.activePerSide;
  const hasPreview = f.profile.teamSize > f.profile.pick || f.profile.activePerSide > 1;
  let games = 0;
  const run = async (ms: { planA?: number[]; planB?: number[]; n: number }[], salt: number, a: AgentSpec = agent) => {
    const r = await e.eval({ format, teams, matchups: ms.map((m, i) => ({ a: 0, b: 1, seed: seed + salt * 100003 + i * 1009, ...m })), agents: [a, a], detail: true, prio });
    if (r.cancelled) throw new Error('Abgebrochen.');
    games += r.matchups.reduce((s, m) => s + cnt(m), 0);
    return r.matchups;
  };
  tick(0.03, 'Grundduell');
  const [base] = await run([{ n: 240 * k }], 1);
  // Own candidates: the solver's mix, then whatever won in free play.
  const key = (x: number[]) => [...x.slice(0, lead)].sort((a, b) => a - b).join() + '|' + [...x.slice(lead)].sort((a, b) => a - b).join();
  const own = new Map<string, number[]>();
  for (const [ids] of (base.preview?.[0]?.own ?? []).sort((a, b) => b[1] - a[1])) own.set(key(ids), ids);
  for (const [l, b, n] of (base.ownPlans ?? []).sort((a, b) => (b[3] + 1) / (b[2] + 2) - (a[3] + 1) / (a[2] + 2))) if (n >= 2 && own.size < 12) own.set(key([...l, ...b]), [...l, ...b]);
  const foePlans = (base.foePlans ?? []).map(([l, b, n, w]) => ({ ids: [...l, ...b], n, w })).sort((a, b) => b.n - a.n);
  const foeN = foePlans.reduce((s, x) => s + x.n, 0) || 1;
  if (!own.size || !hasPreview) own.set('all', mine.map((_, i) => i).slice(0, f.profile.pick));
  tick(0.15, 'Aufstellungen vergleichen');
  let cand = [...own.values()].slice(0, 12).map((ids) => ({ ids, m: null as MatchupResult | null }));
  const add = async (xs: typeof cand, n: number, salt: number) => {
    const r = await run(xs.map((x) => ({ planA: x.ids, n })), salt);
    xs.forEach((x, i) => { x.m = x.m ? join(x.m, r[i]) : r[i]; });
  };
  await add(cand, 60 * k, 2);
  const good = (x: (typeof cand)[number]) => { const r = of(x.m!); return r.rate - 0.5 * (r.hi - r.lo) * 0.5; };
  cand = cand.sort((a, b) => good(b) - good(a));
  tick(0.4, 'Beste Aufstellungen vertiefen');
  await add(cand.slice(0, 5), 120 * k, 3);
  cand = [...cand.slice(0, 5).sort((a, b) => good(b) - good(a)), ...cand.slice(5)];
  // The winner was picked for being high: play it again for an honest number.
  const [fresh] = await run([{ planA: cand[0].ids, n: 240 * k }], 4);
  const best = cand[0];
  const alt = cand.slice(1).sort((a, b) => Number(sameLead(a.ids, best.ids, lead)) - Number(sameLead(b.ids, best.ids, lead)) || good(b) - good(a)).slice(0, 3);
  tick(0.6, 'Antworten auf gegnerische Leads');
  const rows = [best, ...alt], leads = new Map<string, { ids: number[]; n: number }>();
  for (const x of foePlans) { const q = [...x.ids.slice(0, lead)].sort((a, b) => a - b).join(), y = leads.get(q); if (y) y.n += x.n; else leads.set(q, { ids: x.ids, n: x.n }); }
  const cols = [...leads.values()].sort((a, b) => b.n - a.n).slice(0, 4);
  const grid = await run(rows.flatMap((r) => cols.map((c) => ({ planA: r.ids, planB: c.ids, n: 40 * k }))), 5);
  const cells = rows.map((_, i) => cols.map((_, j) => of(grid[i * cols.length + j])));
  tick(0.8, 'Erster Zug');
  const openings = await Promise.all(cols.map(async (c, j) => {
    const r = await e.send({ op: 'opening', format, a: teams[0], b: teams[1], planA: best.ids, planB: c.ids, agent, samples: 40 * k });
    const top = rows.map((x, i) => ({ x, r: cells[i][j] })).sort((a, b) => b.r.rate - a.r.rate)[0];
    const better = top.x !== best && top.r.lo > cells[0][j].rate ? { lead: names(mine, top.x.ids.slice(0, lead)), back: names(mine, top.x.ids.slice(lead)), result: top.r } : null;
    return { foeLead: names(foe, c.ids.slice(0, lead)), share: c.n / foeN, result: cells[0][j], value: r.value, me: r.me.slice(0, 3), foe: r.foe.slice(0, 3), better };
  }));
  const d = join(best.m!, fresh), n = cnt(d);
  const thr = new Map<string, { foe: string; move: string; v: Map<string, number>; c: number; one: number }>();
  for (const [fi, move, oi, c, , full] of d.lost ?? []) { const q = `${fi}|${move}`, x = thr.get(q) ?? { foe: foe[fi].species, move, v: new Map(), c: 0, one: 0 }; x.c += c; x.one += full; x.v.set(mine[oi].species, (x.v.get(mine[oi].species) ?? 0) + c); thr.set(q, x); }
  const threats = [...thr.values()].sort((a, b) => b.c - a.c).slice(0, 6).map((x) => ({ foe: x.foe, move: x.move, victims: [...x.v].sort((a, b) => b[1] - a[1]).slice(0, 2).map((y) => y[0]), perGame: x.c / n, oneHit: x.one / x.c }));
  const carriers = mine.map((s, i) => ({ name: s.species, dealt: (d.dealt?.[i] ?? 0) / n, kos: (d.won ?? []).filter((x) => x[0] === i).reduce((a, x) => a + x[3], 0) / n, brought: (d.brought?.[i][0] ?? 0) / n, survives: d.brought?.[i][0] ? (d.alive?.[i] ?? 0) / d.brought[i][0] : 0, role: [...setRoles(f, s)].filter((r) => r !== 'protect').slice(0, 3).map((r) => ROLE_LABEL[r]).join(', ') })).filter((c) => c.brought > 0.02).sort((a, b) => b.dealt - a.dealt);
  const danger = new Map<number, number>();
  for (const [fi, , , c] of d.lost ?? []) danger.set(fi, (danger.get(fi) ?? 0) + c);
  const targets = [...danger].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([fi, c]) => ({ name: foe[fi].species, perGame: c / n, answers: [...(d.won ?? [])].filter((x) => x[2] === fi).sort((a, b) => b[3] - a[3]).slice(0, 2).map((x) => `${mine[x[0]].species} mit ${x[1]}`) }));
  tick(0.88, 'Schaden nachrechnen');
  const jobs = [
    ...[...(d.won ?? [])].sort((a, b) => b[3] - a[3]).slice(0, 4).map(([o1, mv, f1]) => ({ a: mine[o1], m: mv, d: foe[f1], mine: true })),
    ...[...(d.lost ?? [])].sort((a, b) => b[3] - a[3]).slice(0, 4).map(([f1, mv, o1]) => ({ a: foe[f1], m: mv, d: mine[o1], mine: false })),
  ];
  const damage = (await Promise.all(jobs.map(async (j) => {
    const spread = String(f.dex.moves.get(j.m).target).startsWith('allAdjacent');
    const r = await e.send({ op: 'calc', format, attacker: pack([j.a]), defender: pack([j.d]), move: j.m, samples: 300, opts: { spread } }).catch(() => null);
    if (!r?.rolls?.length) return null;
    const hp = r.defender.hp, lo = r.rolls[0][0] / hp, hi = r.rolls[r.rolls.length - 1][0] / hp;
    return { from: r.attacker.species, move: j.m, to: r.defender.species, mine: j.mine, min: lo, max: hi, ko: r.koChance, hits: r.koChance > 0.995 ? 'besiegt sicher mit einem Treffer' : r.koChance > 0 ? `besiegt in ${pc(r.koChance)} der Fälle mit einem Treffer` : lo >= 0.5 ? 'besiegt mit zwei Treffern' : hi >= 0.5 ? 'braucht meist zwei bis drei Treffer' : 'braucht mindestens drei Treffer' };
  }))).filter((x) => x !== null);
  tick(0.94, 'Best of 3');
  // Game two against a player who saw game one: their best reply to our plan.
  const wj = cols.map((_, j) => j).sort((a, b) => cells[0][a].rate - cells[0][b].rate)[0] ?? 0;
  const reply = rows.map((x, i) => ({ x, r: cells[i][wj] })).sort((a, b) => b.r.rate - a.r.rate)[0];
  const row = (x: (typeof cand)[number], r = of(x.m!)): PlanRow => ({ lead: names(mine, x.ids.slice(0, lead)), back: names(mine, x.ids.slice(lead)), ids: x.ids, result: r });
  const overall = of(base), br = of(fresh);
  const known = cells[0][wj]?.rate ?? br.rate;
  // An edge is only called one when the interval leaves 50 % out.
  const verdict = br.lo > 0.5 ? (known >= 0.45 ? 'Du bist im Vorteil' : 'Im Vorteil, solange der Gegner den Plan nicht kennt') : br.hi >= 0.5 ? 'Offenes Duell' : br.rate > 0.4 ? 'Leichter Nachteil für dich' : 'Schweres Duell';
  const rules: Gameplan['rules'] = [];
  for (const x of openings) {
    const a = x.me[0];
    if (a) rules.push({ when: `Gegner beginnt mit ${list(x.foeLead)} (in ${pc(x.share)} der Partien)`, then: say(a.action), why: `Die Suche wählt das in ${pc(a.p)} der Fälle. ${pc(x.result.rate)} Siege in ${x.result.games} Partien.` });
    if (x.better) rules.push({ when: `Du erwartest ${list(x.foeLead)}`, then: `Beginne besser mit ${list(x.better.lead)}, hinten ${list(x.better.back)}`, why: `${pc(x.better.result.rate)} statt ${pc(x.result.rate)} Siege.` });
  }
  for (const t of targets.slice(0, 2)) if (t.answers.length) rules.push({ when: `${t.name} ist auf dem Feld`, then: `Zuerst besiegen, am besten durch ${list(byUser(t.answers))}`, why: `Es schaltet im Schnitt ${t.perGame.toFixed(1).replace('.', ',')} deiner Pokémon pro Partie aus.` });
  for (const t of threats.filter((q) => q.oneHit > 0.4).slice(0, 2)) rules.push({ when: `${t.foe} kann ${t.move} einsetzen`, then: `${t.victims[0]} schützen oder auswechseln`, why: `${pc(t.oneHit)} dieser K.o. kommen aus voller KP.` });
  const foeRoles = foe.map((s) => ({ s, r: setRoles(f, s) }));
  const warnings = [
    ...foeRoles.filter((x) => x.r.has('trickroom')).slice(0, 1).map((x) => `${x.s.species} kann Bizarroraum setzen. Dann handeln langsame Pokémon zuerst.`),
    ...foeRoles.filter((x) => x.r.has('tailwind')).slice(0, 1).map((x) => `${x.s.species} kann Rückenwind setzen und das Tempo für vier Züge verdoppeln.`),
    ...foeRoles.filter((x) => x.r.has('redirect')).slice(0, 1).map((x) => `${x.s.species} kann Einzelangriffe auf sich lenken.`),
    ...foeRoles.filter((x) => x.r.has('fakeout')).slice(0, 2).map((x) => `${x.s.species} hat Mogelhieb und kann im ersten Zug ein Pokémon aufhalten.`),
    ...foe.filter((s) => megaOf(f, s)).map((s) => `${s.species} kann sich zu ${megaOf(f, s)} entwickeln.`),
  ];
  const p = br.rate;
  tick(1, 'Fertig');
  return {
    format, games, agent: 'search', ms: Date.now() - t0, created: Date.now(), mine, foe, foeType: archetype(f, foe), myType: archetype(f, mine), overall,
verdict,
    best: row(best, br), alternatives: alt.map((x) => row(x)), foePlans: foePlans.slice(0, 5).map((x) => ({ lead: names(foe, x.ids.slice(0, lead)), back: names(foe, x.ids.slice(lead)), ids: x.ids, share: x.n / foeN, result: rate(x.w, x.n) })),
    matrix: { own: rows.map((r) => r.ids), foe: cols.map((c) => c.ids), cells }, openings, threats, carriers, targets, damage,
    bo3: { independent: p * p * (3 - 2 * p), adapted: cells[0][wj] ?? br, adaptedPlan: cols[wj] ? names(foe, cols[wj].ids) : [], answer: reply && reply.x !== best ? row(reply.x, reply.r) : null }, rules, warnings,
  };
}

const sameLead = (a: number[], b: number[], n: number) => a.slice(0, n).every((x) => b.slice(0, n).includes(x));

export function join(a: MatchupResult, b: MatchupResult): MatchupResult {
  const sum = <T extends any[]>(x: T[] = [], y: T[] = [], keys: number, add: (p: T, q: T) => void): T[] => { const m = new Map<string, T>(); for (const r of [...x, ...y]) { const k = JSON.stringify(r.slice(0, keys)), o = m.get(k); if (o) add(o, r); else m.set(k, [...r] as T); } return [...m.values()]; };
  return {
    ...a, w: a.w + b.w, l: a.l + b.l, t: a.t + b.t, unfinished: a.unfinished + b.unfinished, errors: a.errors + b.errors, turns: a.turns + b.turns,
    lost: sum(a.lost, b.lost, 3, (p, q) => { p[4] = (p[4] * p[3] + q[4] * q[3]) / (p[3] + q[3]); p[3] += q[3]; p[5] += q[5]; }), won: sum(a.won, b.won, 3, (p, q) => { p[3] += q[3]; }),
    ownPlans: sum(a.ownPlans, b.ownPlans, 2, (p, q) => { p[2] += q[2]; p[3] += q[3]; }), foePlans: sum(a.foePlans, b.foePlans, 2, (p, q) => { p[2] += q[2]; p[3] += q[3]; }), leads: sum(a.leads, b.leads, 2, (p, q) => { p[2] += q[2]; p[3] += q[3]; }),
    dealt: a.dealt?.map((x, i) => x + b.dealt![i]), brought: a.brought?.map((x, i) => [x[0] + b.brought![i][0], x[1] + b.brought![i][1]] as [number, number]), alive: a.alive?.map((x, i) => x + b.alive![i]),
  };
}
