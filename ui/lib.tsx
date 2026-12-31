import { getLang, num, share, tx } from '../src/core/i18n.ts';
import { CircleAlert, CircleCheck, Trophy } from 'lucide-preact';
import LOGO from './icon.svg';
import type { ComponentChildren, JSX } from 'preact';
import { useCallback, useEffect, useRef, useState } from 'preact/hooks';

export async function api<T = any>(m: string, p: any = {}): Promise<T> {
  let r: Response;
  try { r = await fetch('/api/rpc', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ m, p }) }); } catch { throw new Error(tx`The program doesn't respond. Please restart it.`); }
  const j = await r.json();
  if (j.error) throw new Error(j.error);
  return j.r;
}

// ---- live values pushed by the server
type Live = { gov: any; lab: any; jobs: Record<string, { p: number; what: string }>; tick: number; online: boolean };
export const live: Live = { gov: null, lab: null, jobs: {}, tick: 0, online: true };
const subs = new Set<() => void>();
const bump = () => { live.tick++; for (const s of subs) s(); };
export const topics = new Map<string, Set<(d: any) => void>>();
export function connect(): void {
  const s = new EventSource('/api/stream');
  s.onopen = () => { live.online = true; bump(); }; s.onerror = () => { live.online = false; bump(); };
  const on = (k: string, f: (d: any) => void) => s.addEventListener(k, (e) => { f(JSON.parse((e as MessageEvent).data)); for (const t of topics.get(k) ?? []) t(JSON.parse((e as MessageEvent).data)); bump(); });
  on('gov', (d) => { live.gov = d; }); on('lab', (d) => { live.lab = d; });
  on('job', (d) => { if (d.done) delete live.jobs[d.id]; else live.jobs[d.id] = d; });
  on('state', () => void api('run.current').then((r) => { live.lab = r; bump(); }));
  on('event', (d) => { if (d.kind === 'best') toast(d.text, false, true); }); on('version', () => {}); on('meta', () => {}); on('warn', (d) => toast(d.text, true));
  void api('run.current').then((r) => { live.lab = r; bump(); });
  void api('gov.get').then((r) => { live.gov = r.now; bump(); });
}
export function useLive(): Live { const [, set] = useState(0); useEffect(() => { const f = () => set((x) => x + 1); subs.add(f); return () => void subs.delete(f); }, []); return live; }
export function useTopic(k: string, f: (d: any) => void): void { const r = useRef(f); r.current = f; useEffect(() => { const g = (d: any) => r.current(d); if (!topics.has(k)) topics.set(k, new Set()); topics.get(k)!.add(g); return () => void topics.get(k)!.delete(g); }, [k]); }

const toasts: { id: number; text: string; bad: boolean; gold: boolean }[] = [];
export function toast(text: string, bad = false, gold = false): void { const t = { id: Math.random(), text, bad, gold }; toasts.push(t); bump(); setTimeout(() => { toasts.splice(toasts.indexOf(t), 1); bump(); }, gold ? 14000 : bad ? 9000 : 6000); }
export const Toasts = () => { useLive(); return <div class="toast" role="status">{toasts.slice(-4).map((t) => <div key={t.id} class={t.gold ? 'gold' : t.bad ? 'bad' : ''}>{t.gold ? <Trophy size={26} /> : t.bad ? <CircleAlert size={18} /> : <CircleCheck size={18} />}<span>{t.gold && <b>{tx`Your team just got better`}</b>}{t.text}</span></div>)}</div>; };

export function useCall<T = any>(m: string, p: any = {}, deps: any[] = []): { data: T | null; error: string; reload: () => void } {
  const [s, set] = useState<{ data: T | null; error: string }>({ data: null, error: '' });
  const [n, again] = useState(0);
  useEffect(() => { let on = true; api<T>(m, p).then((data) => on && set({ data, error: '' })).catch((e) => on && set((o) => ({ ...o, error: e.message }))); return () => { on = false; }; }, [n, ...deps]);
  return { ...s, reload: useCallback(() => again((x) => x + 1), []) };
}
/** Runs an action, shows its error, and blocks a second click meanwhile. */
export function useAct(): [boolean, (f: () => Promise<any>) => Promise<void>] {
  const [busy, set] = useState(false);
  return [busy, async (f) => { if (busy) return; set(true); try { await f(); } catch (e) { toast((e as Error).message, true); } finally { set(false); } }];
}

// ---- words and numbers
export const pc = (x: number | null | undefined, d = 1) => (x === null || x === undefined ? tx`unknown` : share(x, d));
export const nf = (x: number, d = 0) => num(x, d);
export const pts = (x: number) => `${x >= 0 ? '+' : '−'}${nf(Math.abs(100 * x), 1)}`;
export const when = (t: number | null | undefined) => (t ? `${day(t)}, ${clock(t)}` : tx`never`);
export const day = (t: number) => new Date(t).toLocaleDateString(getLang() === 'de' ? 'de-DE' : 'en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
export const clock = (t: number) => new Date(t).toLocaleTimeString(getLang() === 'de' ? 'de-DE' : 'en-GB', { hour: '2-digit', minute: '2-digit' });
export const span = (ms: number) => { const m = Math.floor(ms / 60000); return m < 1 ? `${Math.floor(ms / 1000)} s` : m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`; };
export const gb = (b: number) => `${nf(b / 2 ** 30, 1)} GB`;
export const go = (h: string) => { location.hash = `#/${h}`; };
export const STAT = [tx`HP`, tx`Atk`, tx`Def`, 'SpA', tx`SpD`, tx`Spe`], KEYS = ['hp', 'atk', 'def', 'spa', 'spd', 'spe'];
const TYPE: Record<string, [string, string]> = { Normal: ['Normal', '#9a9d8f'], Fire: [tx`Fire`, '#e8703a'], Water: [tx`Water`, '#4b90d8'], Electric: [tx`Electric`, '#d9b526'], Grass: [tx`Grass`, '#5aa84f'], Ice: [tx`Ice`, '#63bdb9'], Fighting: [tx`Fighting`, '#c4484f'], Poison: [tx`Poison`, '#a05fc0'], Ground: [tx`Ground`, '#c08a4a'], Flying: [tx`Flying`, '#7f9ddb'], Psychic: [tx`Psychic`, '#e4648b'], Bug: [tx`Bug`, '#93a82c'], Rock: [tx`Rock`, '#b0a06a'], Ghost: [tx`Ghost`, '#6d64a8'], Dragon: [tx`Dragon`, '#4d64c9'], Dark: [tx`Dark`, '#6b6272'], Steel: [tx`Steel`, '#5f91a5'], Fairy: [tx`Fairy`, '#d982c4'] };
export const typeName = (t: string) => TYPE[t]?.[0] ?? t;
export const typeColor = (t?: string) => TYPE[t ?? '']?.[1] ?? 'var(--line)';
export const Type = ({ t }: { t: string }) => <span class="type" style={`--t:${typeColor(t)}`}>{typeName(t)}</span>;

// ---- format data
export interface Dex { profile: any; species: any[]; moves: any[]; megas: any[]; items: any[]; natures: any[]; abilities: any[]; by: Map<string, any>; move: Map<string, any> }
let dexP: Promise<Dex> | null = null, dexNow: Dex | null = null;
export function resetDex(): void { dexP = null; dexNow = null; }
export function loadDex(): Promise<Dex> { return (dexP ??= api('dex').then((d) => (dexNow = { ...d, by: new Map(d.species.map((s: any) => [s.name, s])), move: new Map(d.moves.map((m: any) => [m.name, m])) }))); }
export function useDex(): Dex | null { const [d, set] = useState(dexNow); useEffect(() => { if (!d) loadDex().then(set).catch((e) => toast(e.message, true)); }, []); return d; }

/** One side's choice for a turn, in words. */
export const act = (a: any[] | undefined) => (a ?? []).filter((x) => x.t !== 'pass').map((x) => (x.t === 'switch' ? (x.user ? tx`${x.user} out, ${x.to} in` : tx`${x.to} comes in`) : `${x.user}${x.mega ? ' (Mega)' : ''}: ${x.move}${x.target ? tx` into ${x.target.name}` : ''}`)).join('; ');

// ---- parts
type C = { children?: ComponentChildren };
export const Page = ({ title, sub, actions, children }: C & { title: string; sub?: ComponentChildren; actions?: ComponentChildren }) => <div class="page"><div class="head"><div><h1>{title}</h1>{sub && <p>{sub}</p>}</div><div class="row">{actions}</div></div>{children}</div>;
export const Panel = ({ title, side, children, flat }: C & { title?: string; side?: ComponentChildren; flat?: boolean }) => <section class={`panel ${flat ? 'flat' : ''}`}>{title && <header><h2>{title}</h2>{side && <div class="row small dim">{side}</div>}</header>}{children}</section>;
export const Btn = ({ main, tiny, bad, ...p }: JSX.HTMLAttributes<HTMLButtonElement> & { main?: boolean; tiny?: boolean; bad?: boolean; disabled?: boolean }) => <button type="button" {...p} class={`btn ${main ? 'main' : ''} ${tiny ? 'tiny' : ''} ${bad ? 'bad' : ''}`} />;
export const Logo = () => <span class="logo" aria-hidden="true" dangerouslySetInnerHTML={{ __html: LOGO }} />;
export const Empty = ({ title, children }: C & { title: string }) => <div class="empty"><h2>{title}</h2>{children}</div>;
export const Err = ({ text }: { text: string }) => (text ? <p class="note warn" role="alert"><CircleAlert size={18} />{text}</p> : null);
export const Good = ({ children }: C) => <p class="note good"><CircleCheck size={18} /><span>{children}</span></p>;
export const Wait = ({ what = tx`Loading …` }: { what?: string }) => <p class="dim">{what}</p>;
export const Tabs = ({ value, set, items }: { value: string; set: (x: string) => void; items: [string, string][] }) => <div class="tabs" role="tablist">{items.map(([k, l]) => <button key={k} role="tab" aria-selected={k === value} onClick={() => set(k)}>{l}</button>)}</div>;
export const Progress = ({ id, idle }: { id: string; idle?: string }) => { const j = useLive().jobs[id]; return j ? <div class="col" style="gap:5px"><div class="prog"><i style={`width:${Math.max(3, 100 * j.p)}%`} /></div><span class="small dim">{j.what}</span></div> : idle ? <span class="small dim">{idle}</span> : null; };
export const Fact = ({ k, children }: C & { k: string }) => <div><dt>{k}</dt><dd class="num">{children}</dd></div>;

/** A win rate is never shown without its uncertainty: band = 95 %, line = 50 %. */
export function Rate({ r, se, lo, hi, d = 1, mark }: { r: number; se?: number; lo?: number; hi?: number; d?: number; mark?: number }) {
  const a = Math.max(0, lo ?? r - 1.96 * (se ?? 0)), b = Math.min(1, hi ?? r + 1.96 * (se ?? 0)), x = (v: number) => `${(100 * v).toFixed(2)}%`;
  const c = a > 0.5 ? 'var(--winm)' : b < 0.5 ? 'var(--losem)' : 'var(--even)';
  return <div class="rate" title={tx`95% range: ${pc(a)} to ${pc(b)}`}><svg aria-hidden="true"><line x1="0" x2="100%" y1="8" y2="8" stroke="var(--line)" stroke-width="2" /><line x1="50%" x2="50%" y1="1" y2="15" stroke="var(--faint)" />{mark !== undefined && <line x1={x(mark)} x2={x(mark)} y1="2" y2="14" stroke="var(--ink)" stroke-width="2" />}<line x1={x(a)} x2={x(b)} y1="8" y2="8" stroke={c} stroke-width="7" opacity=".38" stroke-linecap="round" /><circle cx={x(r)} cy="8" r="4.5" fill={c} /></svg><span class="num">{pc(r, d)} <span class="dim small">±{nf(50 * (b - a), 1)}</span></span></div>;
}

export function Line({ data, y, band, label, from, to, h = 210, gold = [] }: { gold?: number[]; data: any[]; y: [string, string, string][]; band?: string; label: (d: any) => string; from?: number; to?: number; h?: number }) {
  const [at, set] = useState<number | null>(null);
  if (data.length < 2) return <p class="dim small">{tx`The curve starts once there are two measurements.`}</p>;
  const vs = data.flatMap((d) => y.map(([k]) => d[k])), lo = from ?? Math.min(...vs) - 0.02, hi = to ?? Math.max(...vs) + 0.02, W = 700, px = (i: number) => 44 + ((W - 54) * i) / (data.length - 1), py = (v: number) => 8 + (h - 30) * (1 - (v - lo) / (hi - lo || 1));
  const step = [0.01, 0.02, 0.05, 0.1, 0.2, 0.25].find((s) => (hi - lo) / s <= 4.5) ?? 0.5, ticks = Array.from({ length: 6 }, (_, k) => (Math.ceil(lo / step - 1e-6) + k) * step).filter((t) => t <= hi + 1e-9), p = at === null ? null : data[at];
  return <div class="col" style="gap:6px"><svg viewBox={`0 0 ${W} ${h}`} style="width:100%;height:auto;display:block" role="img" aria-label={y.map((q) => q[1]).join(tx` and `)} onMouseLeave={() => set(null)} onMouseMove={(e) => { const b = e.currentTarget.getBoundingClientRect(); set(Math.max(0, Math.min(data.length - 1, Math.round((((e.clientX - b.left) / b.width) * W - 44) / (W - 54) * (data.length - 1))))); }}>
    {ticks.map((t) => <g key={t}><line x1="44" x2={W - 10} y1={py(t)} y2={py(t)} stroke="var(--line)" stroke-width=".7" /><text x="38" y={py(t) + 4} text-anchor="end" font-size="11" fill="var(--faint)">{share(t)}</text></g>)}
    {band && lo < 0.5 && hi > 0.5 && <line x1="44" x2={W - 10} y1={py(0.5)} y2={py(0.5)} stroke="var(--faint)" stroke-dasharray="4 4" />}
    {y.map(([k, , c]) => <path key={k} d={data.map((d, i) => `${i ? 'L' : 'M'}${px(i).toFixed(1)} ${py(d[k]).toFixed(1)}`).join('')} fill="none" stroke={c} stroke-width="2.2" stroke-linejoin="round" />)}
    {gold.map((i) => <g key={i}><title>{tx`New best team`}</title><path d={`M${px(i)} ${py(data[i][y[0][0]]) - 7}l7 7-7 7-7-7Z`} fill="var(--gold)" stroke="var(--panel)" stroke-width="2" /></g>)}
    {p && <line x1={px(at!)} x2={px(at!)} y1="8" y2={h - 22} stroke="var(--dim)" />}{p && y.map(([k, , c]) => <circle key={k} cx={px(at!)} cy={py(p[k])} r="4" fill={c} />)}
  </svg><div class="row small dim" style="gap:6px 22px">{y.map(([k, l, c]) => <span key={k}><span style={`display:inline-block;width:12px;height:3px;background:${c};margin-right:6px;vertical-align:middle`} />{l}{p ? `: ${pc(p[k])}` : ''}</span>)}{gold.length > 0 && <span class="gain"><svg width="12" height="12" viewBox="0 0 14 14" style="margin-right:6px;vertical-align:-1px"><path d="M7 0l7 7-7 7-7-7Z" fill="currentColor" /></svg>{tx`New best team`}</span>}<span>{p ? label(p) : ''}</span></div></div>;
}

export const Names = ({ list, dex }: { list: string[]; dex?: Dex | null }) => <span class="names">{list.map((n, i) => <span key={i} style={dex?.by.get(n) ? `--t:${typeColor(dex.by.get(n).types[0])}` : ''}>{n}</span>)}</span>;
export function Mon({ s, dex, fresh, children }: C & { s: any; dex: Dex | null; fresh?: boolean }) {
  const i = dex?.by.get(s.species), max = dex?.profile.maxPerStat ?? 32;
  return <article class={`mon ${fresh ? 'new' : ''}`} style={`--t:${typeColor(i?.types[0])};--t2:${typeColor(i?.types[1] ?? i?.types[0])}`}><header><h3>{s.species}</h3><span class="row" style="gap:4px 14px">{i?.types.map((t: string) => <Type key={t} t={t} />)}{fresh && <span class="fresh">{tx`New on the team`}</span>}</span></header>
    <span class="small dim">{[s.item || tx`No item`, s.ability || tx`No ability`, s.nature || tx`No nature`].join(', ')}</span><ul>{[...s.moves, ...Array(Math.max(0, Math.min(4, i?.moves.length ?? 4) - s.moves.length)).fill('')].map((m: string, k) => <li key={k} class={m ? '' : 'none'}>{m || tx`None`}</li>)}</ul>
    <div class="sp">{KEYS.map((k, n) => <div key={k}><span>{STAT[n]}</span><b>{s.points[k]}</b><i style={`--w:${(100 * s.points[k]) / max}%`} /></div>)}</div>{children}</article>;
}
/** Open spots are shown as such and are not an error. */
export const TeamView = ({ team, dex, base }: { team: any[]; dex: Dex | null; base?: any[] }) => <div class="grid g3">{team.map((s, i) => <Mon key={i} s={s} dex={dex} fresh={!!base && !base.some((b) => b.species === s.species)} />)}{Array.from({ length: Math.max(0, (dex?.profile.teamSize ?? team.length) - team.length) }, (_, i) => <article key={`o${i}`} class="mon open"><h3>{tx`None`}</h3><span class="small dim">{tx`Open spot`}</span></article>)}</div>;
const PART: Record<string, string> = { item: 'Item', ability: tx`Ability`, moves: tx`Moves`, nature: tx`Nature`, points: tx`Points` };
export const openText = (o: any): string => [o.slots === 1 ? tx`1 Pokémon` : o.slots ? tx`${o.slots} Pokémon` : '', ...o.sets.map((s: any) => `${s.species} (${s.parts.map((p: string) => PART[p]).join(', ')})`)].filter(Boolean).join(', ');
/** What the lab will fill in. */
export const Open = ({ o }: { o: any }) => (o ? <p class="note"><b>{tx`Still open:`}</b> {openText(o)}. {tx`The lab fills this in when you start a run.`}</p> : null);

/** Choose a saved team or paste one. */
export function TeamPick({ label, value, set }: { label: string; value: any[] | null; set: (t: any[] | null, name: string) => void }) {
  const { data } = useCall<any[]>('teams.list'), [mode, setMode] = useState(''), [text, setText] = useState(''), [err, setErr] = useState(''), dex = useDex();
  // Read what was pasted by itself, half a second after the last change.
  useEffect(() => {
    if (mode !== 'text') return;
    set(null, ''); setErr('');
    if (!text.trim()) return;
    let off = false;
    const h = setTimeout(() => api('teams.parse', { text }).then((r) => { if (off) return; if (r.problems.length) setErr(r.problems[0]); else if (r.open) setErr(tx`Still open: ${openText(r.open)}`); else set(r.team, tx`Pasted team`); }).catch((e) => { if (!off) setErr(e.message); }), 500);
    return () => { off = true; clearTimeout(h); };
  }, [mode, text]);
  return <Panel title={label}><div class="row"><select aria-label={label} value={mode} onChange={(e) => { const v = e.currentTarget.value; setMode(v); const t = data?.find((x) => String(x.id) === v); setErr(t?.open ? tx`Still open: ${openText(t.open)}` : ''); set(t && !t.open ? t.team : null, t?.name ?? ''); }}><option value="">{tx`Choose a team`}</option>{data?.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}<option value="text">{tx`Paste a team`}</option></select></div>
    {mode === 'text' && <div class="col"><textarea rows={7} value={text} onInput={(e) => setText(e.currentTarget.value)} aria-label={tx`${label}: team text`} placeholder={tx`Showdown text, JSON or pokepast.es link`} /></div>}<Err text={err} />
    {value && <Names list={value.map((s) => s.species)} dex={dex} />}</Panel>;
}
export const copy = async (t: string, what = tx`Copied.`) => { try { await navigator.clipboard.writeText(t); toast(what); } catch { toast(tx`Copying is blocked here. Select the text by hand.`, true); } };
export function download(name: string, text: string): void { const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([text], { type: 'application/json' })); a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 5000); }
