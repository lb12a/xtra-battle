import { tx } from '../src/core/i18n.ts';
import { ArrowDown, ArrowUp, Copy, Eye, FlaskConical, Plus, Trash2, X } from 'lucide-preact';
import { useEffect, useState } from 'preact/hooks';
import type { Act, Cond, Step, Tactic } from '../src/core/tactics.ts';
import { act as actionText, api, Btn, Empty, Err, go, Names, nf, Page, Panel, pc, Progress, pts, Rate, STAT, toast, typeName, useAct, useCall, useDex, Wait, type Dex } from './lib.tsx';

// ---- rules in words
const TRAITS = ['type', 'move', 'ability', 'item'];
const trait = (w: string) => { const i = w.indexOf(':'), k = w.slice(0, i); return i > 0 && TRAITS.includes(k) ? { k, v: w.slice(i + 1).trim() } : null; };
export function whoText(w: string | undefined, own: boolean): string {
  if (!w || w === '*') return own ? tx`any of yours` : tx`any opponent`;
  const t = trait(w);
  if (!t) return w;
  return t.k === 'type' ? tx`a ${typeName(t.v)} type` : t.k === 'move' ? tx`a Pokémon that knows ${t.v}` : t.k === 'ability' ? tx`a Pokémon with ${t.v}` : tx`a Pokémon holding ${t.v}`;
}
const WEATHER: [string, string][] = [['any', tx`any weather`], ['none', tx`no weather`], ['sun', tx`Sun`], ['rain', tx`Rain`], ['sand', tx`Sandstorm`], ['snow', tx`Snow`]];
const TERRAIN: [string, string][] = [['any', tx`any terrain`], ['none', tx`no terrain`], ['electric', tx`Electric Terrain`], ['grassy', tx`Grassy Terrain`], ['misty', tx`Misty Terrain`], ['psychic', tx`Psychic Terrain`]];
const STATUS: [string, string][] = [['any', tx`any status`], ['none', tx`no status`], ['burn', tx`burned`], ['paralysis', tx`paralyzed`], ['poison', tx`poisoned`], ['sleep', tx`asleep`], ['freeze', tx`frozen`]];
const BOOST: [string, string][] = [['atk', STAT[1]], ['def', STAT[2]], ['spa', STAT[3]], ['spd', STAT[4]], ['spe', STAT[5]]];
const of = (l: [string, string][], v: unknown) => l.find((x) => x[0] === v)?.[1] ?? String(v ?? '');
const signed = (n: number) => (n > 0 ? `+${n}` : String(n).replace('-', '−'));

function condText(c: Cond): string {
  const own = c.side !== 'foe', m = whoText(c.mon, own);
  const plain = (): string => {
    switch (c.k) {
      case 'turn': return c.min === c.max ? tx`it is turn ${c.min}` : (c.max ?? 999) >= 120 ? tx`it is turn ${c.min} or later` : tx`it is turn ${c.min} to ${c.max}`;
      case 'mon': {
        const at = c.at === 'bench' ? tx`${m} is on the bench` : c.at === 'fainted' ? tx`${m} has fainted` : c.at === 'team' ? tx`${m} is on the team` : tx`${m} is out`;
        const x = [c.hpMin !== undefined || c.hpMax !== undefined ? tx`HP between ${c.hpMin ?? 0} and ${c.hpMax ?? 100}%` : '', c.status ? of(STATUS, c.status) : '', c.stat ? tx`${of(BOOST, c.stat)} at ${signed(c.boostMin ?? -6)} to ${signed(c.boostMax ?? 6)}` : '', c.fresh === true ? tx`just came in` : c.fresh === false ? tx`in since at least last turn` : '', (c.count ?? 1) > 1 ? tx`at least ${c.count} of them` : ''].filter(Boolean);
        return x.length ? `${at} (${x.join(', ')})` : at;
      }
      case 'weather': return tx`weather: ${of(WEATHER, c.v)}`;
      case 'terrain': return tx`terrain: ${of(TERRAIN, c.v)}`;
      case 'trickroom': return tx`Trick Room is up`;
      case 'tailwind': return own ? tx`your Tailwind is blowing` : tx`the opponent's Tailwind is blowing`;
      case 'screen': return own ? tx`your screens are up` : tx`the opponent's screens are up`;
      case 'left': return own ? tx`you have ${c.min} to ${c.max} Pokémon left` : tx`the opponent has ${c.min} to ${c.max} Pokémon left`;
      case 'used': return tx`${m} has just used ${c.move || '…'}`;
      case 'first': return tx`${whoText(c.mon, true)} moves before ${whoText(c.foe, false)}`;
      case 'mega': return own ? tx`you have already Mega Evolved` : tx`the opponent has already Mega Evolved`;
      case 'done': return c.turns ? tx`step ${c.step} was played at least ${c.turns} turns ago` : tx`step ${c.step} was played`;
      default: return tx`a ${c.v}% roll succeeds`;
    }
  };
  return c.not ? tx`not true: ${plain()}` : plain();
}
const MOVES: [string, string][] = [['*', tx`any move`], ['attack', tx`any attack`], ['status', tx`any status move`], ['protect', tx`Protect or a similar move`]];
const TARGETS: [string, string][] = [['auto', tx`the AI picks the target`], ['ally', tx`its own partner`], ['weakest', tx`the opponent with the least HP`], ['healthiest', tx`the opponent with the most HP`], ['left', tx`the left opponent`], ['right', tx`the right opponent`], ['foe', tx`a certain opponent`]];
function actText(a: Act): string {
  const m = whoText(a.mon, true), mv = of(MOVES, a.move ?? '*');
  if (a.do === 'switch') return tx`${m} switches out, ${whoText(a.to, true)} comes in`;
  if (a.do === 'send') return tx`${whoText(a.to, true)} comes in as the replacement`;
  if (a.do === 'stay') return tx`${m} does not switch out`;
  if (a.do === 'avoid') return tx`${m} does not use ${mv}`;
  const t = a.target === 'foe' ? tx` into ${whoText(a.to, false)}` : a.target && a.target !== 'auto' ? tx` into ${of(TARGETS, a.target)}` : '';
  return tx`${m} uses ${mv}` + t + (a.mega === true ? tx`, with Mega Evolution` : a.mega === false ? tx`, without Mega Evolution` : '');
}
export const stepText = (s: Step): string => {
  const w = s.when.map(condText).join(s.any ? tx` or ` : tx` and `), d = s.do.map(actText).join(tx` and `) || tx`nothing chosen yet`;
  return w ? tx`When ${w}: ${d}.` : tx`Whenever possible: ${d}.`;
};

// ---- fields
const Sel = ({ label, value, set, items }: { label: string; value: string; set: (v: string) => void; items: [string, string][] }) => <select aria-label={label} title={label} value={value} onChange={(e) => set(e.currentTarget.value)}>{items.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select>;
const Num = ({ label, value, set, min, max }: { label: string; value: number; set: (v: number) => void; min: number; max: number }) => <input class="n" type="number" aria-label={label} title={label} value={value} min={min} max={max} onChange={(e) => { const v = Math.round(Number(e.currentTarget.value)); set(Math.min(max, Math.max(min, Number.isFinite(v) ? v : min))); }} />;
const Free = ({ label, value, set, list }: { label: string; value: string; set: (v: string) => void; list: string }) => <input list={list} aria-label={label} placeholder={label} value={value} onChange={(e) => set(e.currentTarget.value.trim())} />;
const Lists = ({ dex }: { dex: Dex }) => <>{([['dl-species', [...dex.species.map((s) => s.name), ...new Set(dex.megas.map((m) => m.name))]], ['dl-move', dex.moves.map((m) => m.name)], ['dl-ability', dex.abilities.map((a) => a.name)], ['dl-item', dex.items.map((i) => i.name)]] as [string, string[]][]).map(([id, l]) => <datalist key={id} id={id}>{l.map((x) => <option key={x} value={x} />)}</datalist>)}</>;

type Ctx = { dex: Dex; team: any[] };
/** Any Pokémon, a certain one, or one described by a trait. */
function Who({ value, set, own, ctx, none }: { value: string; set: (w: string) => void; own: boolean; ctx: Ctx; none?: string }) {
  const [open, setOpen] = useState(''), names: string[] = own ? ctx.team.map((s) => s.species) : [], t = trait(value), free = value !== '*' && value !== '';
  const kind = free ? t?.k ?? (names.includes(value) ? `=${value}` : 'name') : open || (value === '' ? '' : '*');
  const pick = (k: string) => { setOpen(TRAITS.includes(k) || k === 'name' ? k : ''); set(k[0] === '=' ? k.slice(1) : k === 'type' ? 'type:Fire' : k === '' ? '' : '*'); };
  return <><select aria-label="Pokémon" value={kind} onChange={(e) => pick(e.currentTarget.value)}>{none !== undefined && <option value="">{none}</option>}<option value="*">{own ? tx`Any of yours` : tx`Any opponent`}</option>{names.length > 0 && <optgroup label={tx`Your team`}>{names.map((n) => <option key={n} value={`=${n}`}>{n}</option>)}</optgroup>}
    <optgroup label={tx`Described by`}><option value="name">{names.length ? tx`Another Pokémon …` : tx`A certain Pokémon …`}</option><option value="type">{tx`Type …`}</option><option value="move">{tx`Knows a move …`}</option><option value="ability">{tx`Ability …`}</option><option value="item">{tx`Item …`}</option></optgroup></select>
    {kind === 'type' ? <Sel label={tx`Type`} value={t?.v ?? 'Fire'} set={(v) => set(`type:${v}`)} items={[...new Set(ctx.dex.species.flatMap((s) => s.types as string[]))].sort().map((x) => [x, typeName(x)])} />
      : kind === 'name' ? <Free label="Pokémon" value={free ? value : ''} set={(v) => set(v || '*')} list="dl-species" />
        : TRAITS.includes(kind) && <Free label={kind === 'move' ? tx`Move` : kind === 'ability' ? tx`Ability` : 'Item'} value={t?.v ?? ''} set={(v) => set(v ? `${kind}:${v}` : '*')} list={`dl-${kind}`} />}</>;
}

function MovePick({ value, set, mon, ctx }: { value: string; set: (m: string) => void; mon: string; ctx: Ctx }) {
  const [open, setOpen] = useState(false), has: string[] = ctx.team.find((s) => s.species === mon)?.moves ?? [...new Set(ctx.team.flatMap((s) => s.moves as string[]))];
  const known = MOVES.some((m) => m[0] === value) || has.includes(value), kind = open || !known ? '+' : value;
  return <><select aria-label={tx`Move`} value={kind} onChange={(e) => { const v = e.currentTarget.value; setOpen(v === '+'); if (v !== '+') set(v); }}>{has.length > 0 && <optgroup label={tx`On the team`}>{has.map((m) => <option key={m} value={m}>{m}</option>)}</optgroup>}<optgroup label={tx`In general`}>{MOVES.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</optgroup><option value="+">{tx`Another move …`}</option></select>{kind === '+' && <Free label={tx`Move`} value={known ? '' : value} set={(v) => { if (v) { set(v); setOpen(false); } }} list="dl-move" />}</>;
}

const KINDS: [string, string][] = [['turn', tx`Turn`], ['mon:own', tx`Your Pokémon`], ['mon:foe', tx`Opponent's Pokémon`], ['used', tx`A move was just used`], ['first', tx`Who is faster`], ['done', tx`An earlier step was played`], ['left', tx`Pokémon left`], ['weather', tx`Weather`], ['terrain', tx`Terrain`], ['trickroom', 'Trick Room'], ['tailwind', 'Tailwind'], ['screen', tx`Screens`], ['mega', tx`Mega Evolution used`], ['chance', tx`Pure chance`]];
const SIDES: [string, string][] = [['own', tx`Yours`], ['foe', tx`The opponent's`]];
const fresh = (k: string): Cond => {
  const base: Record<string, Cond> = { turn: { k: 'turn', min: 1, max: 1 }, 'mon:own': { k: 'mon', side: 'own', mon: '*', at: 'field' }, 'mon:foe': { k: 'mon', side: 'foe', mon: '*', at: 'field' }, used: { k: 'used', side: 'foe', mon: '*', move: 'Protect' }, first: { k: 'first', mon: '*', foe: '*' }, done: { k: 'done', step: 1, turns: 1 }, left: { k: 'left', side: 'own', min: 1, max: 2 }, weather: { k: 'weather', v: 'rain' }, terrain: { k: 'terrain', v: 'any' }, trickroom: { k: 'trickroom' }, tailwind: { k: 'tailwind', side: 'own' }, screen: { k: 'screen', side: 'foe' }, mega: { k: 'mega', side: 'foe' }, chance: { k: 'chance', v: 50 } };
  return base[k];
};

function CondRow({ c, set, drop, ctx }: { c: Cond; set: (c: Cond) => void; drop: () => void; ctx: Ctx }) {
  const up = (x: Partial<Cond>) => set({ ...c, ...x }), own = c.side !== 'foe', extra = c.k === 'mon' && c.at !== 'fainted';
  const without = (...k: (keyof Cond)[]) => { const x: any = { ...c }; for (const q of k) delete x[q]; return x as Cond; };
  return <div class="rule"><Sel label={tx`Condition`} value={c.k === 'mon' ? `mon:${c.side}` : c.k} set={(k) => set({ ...fresh(k), ...(c.not ? { not: true } : {}) })} items={KINDS} /><Sel label={tx`Must it be true?`} value={c.not ? 'no' : 'yes'} set={(v) => set(v === 'no' ? { ...c, not: true } : without('not'))} items={[['yes', tx`is true`], ['no', tx`is not true`]]} />
    {['tailwind', 'screen', 'mega', 'left', 'used'].includes(c.k) && <Sel label={tx`Side`} value={c.side ?? 'own'} set={(v) => up({ side: v as 'own', ...(c.k === 'used' ? { mon: '*' } : {}) })} items={SIDES} />}
    {c.k === 'turn' && <>{c.min !== c.max && <span>{tx`from`}</span>}<Num label={tx`From turn`} value={c.min ?? 1} set={(v) => up({ min: v, max: Math.max(v, c.max ?? 999) })} min={1} max={120} /><Sel label={tx`Until`} value={c.min === c.max ? 'same' : (c.max ?? 999) >= 120 ? 'open' : 'to'} set={(v) => up({ max: v === 'same' ? c.min : v === 'open' ? 999 : (c.min ?? 1) + 1 })} items={[['same', tx`only this turn`], ['to', tx`until turn`], ['open', tx`and every turn after`]]} />{c.min !== c.max && (c.max ?? 999) < 120 && <Num label={tx`Until turn`} value={c.max ?? 2} set={(v) => up({ max: v })} min={(c.min ?? 1) + 1} max={119} />}</>}
    {(c.k === 'mon' || c.k === 'used') && <Who value={c.mon ?? '*'} set={(w) => up({ mon: w || '*' })} own={own} ctx={ctx} />}
    {c.k === 'mon' && <Sel label={tx`Where`} value={c.at ?? 'field'} set={(v) => set({ ...without(...(v === 'fainted' ? ['hpMin', 'hpMax', 'status', 'stat', 'boostMin', 'boostMax', 'fresh'] as (keyof Cond)[] : [])), at: v as 'field' })} items={[['field', tx`on the field`], ['bench', tx`on the bench`], ['fainted', tx`fainted`], ['team', tx`on the team`]]} />}
    {c.k === 'used' && <MovePick value={c.move ?? ''} set={(m) => up({ move: m })} mon={own ? c.mon ?? '' : '-'} ctx={own ? ctx : { ...ctx, team: [] }} />}
    {c.k === 'first' && <><Who value={c.mon ?? '*'} set={(w) => up({ mon: w || '*' })} own ctx={ctx} /><span>{tx`before`}</span><Who value={c.foe ?? '*'} set={(w) => up({ foe: w || '*' })} own={false} ctx={ctx} /></>}
    {c.k === 'left' && <><Num label={tx`At least`} value={c.min ?? 0} set={(v) => up({ min: v, max: Math.max(v, c.max ?? 6) })} min={0} max={6} /><span>{tx`to`}</span><Num label={tx`At most`} value={c.max ?? 6} set={(v) => up({ max: v, min: Math.min(v, c.min ?? 0) })} min={0} max={6} /></>}
    {c.k === 'weather' && <Sel label={tx`Weather`} value={String(c.v)} set={(v) => up({ v })} items={WEATHER} />}{c.k === 'terrain' && <Sel label={tx`Terrain`} value={String(c.v)} set={(v) => up({ v })} items={TERRAIN} />}
    {c.k === 'done' && <><span>{tx`Step`}</span><Num label={tx`Step`} value={c.step ?? 1} set={(v) => up({ step: v })} min={1} max={24} /><span>{tx`at least`}</span><Num label={tx`Turns ago`} value={c.turns ?? 0} set={(v) => up({ turns: v })} min={0} max={99} /><span>{tx`turns ago`}</span></>}
    {c.k === 'chance' && <><Num label={tx`Percent`} value={Number(c.v)} set={(v) => up({ v })} min={1} max={100} /><span>%</span></>}
    <button type="button" class="x" aria-label={tx`Remove condition`} title={tx`Remove condition`} onClick={drop}><X size={16} /></button>
    {extra && <div class="more"><Sel label="HP" value={c.hpMin === undefined && c.hpMax === undefined ? '' : 'hp'} set={(v) => (v ? up({ hpMin: 0, hpMax: 50 }) : set(without('hpMin', 'hpMax')))} items={[['', tx`any HP`], ['hp', tx`HP in % between`]]} />{(c.hpMin !== undefined || c.hpMax !== undefined) && <><Num label={tx`At least`} value={c.hpMin ?? 0} set={(v) => up({ hpMin: v })} min={0} max={100} /><span>{tx`and`}</span><Num label={tx`At most`} value={c.hpMax ?? 100} set={(v) => up({ hpMax: v })} min={0} max={100} /></>}
      <Sel label="Status" value={c.status ?? ''} set={(v) => (v ? up({ status: v }) : set(without('status')))} items={[['', tx`status doesn't matter`], ...STATUS]} />
      <Sel label={tx`Stat stages`} value={c.stat ?? ''} set={(v) => (v ? up({ stat: v, boostMin: c.boostMin ?? 1, boostMax: c.boostMax ?? 6 }) : set(without('stat', 'boostMin', 'boostMax')))} items={[['', tx`stat stages don't matter`], ...BOOST]} />{c.stat && <><Num label={tx`At least`} value={c.boostMin ?? -6} set={(v) => up({ boostMin: v })} min={-6} max={6} /><span>{tx`to`}</span><Num label={tx`At most`} value={c.boostMax ?? 6} set={(v) => up({ boostMax: v })} min={-6} max={6} /></>}
      {c.at === 'field' && <Sel label={tx`On the field since`} value={c.fresh === undefined ? '' : c.fresh ? 'new' : 'old'} set={(v) => (v ? up({ fresh: v === 'new' }) : set(without('fresh')))} items={[['', tx`no matter how long`], ['new', tx`just came in`], ['old', tx`in since at least last turn`]]} />}
      <Sel label={tx`How many`} value={String(c.count ?? 1)} set={(v) => (v === '1' ? set(without('count')) : up({ count: Number(v) }))} items={[['1', tx`one is enough`], ['2', tx`at least two`], ['3', tx`at least three`]]} /></div>}</div>;
}

function ActRow({ a, set, drop, ctx }: { a: Act; set: (a: Act) => void; drop: () => void; ctx: Ctx }) {
  const up = (x: Partial<Act>) => set({ ...a, ...x }), own = ctx.team.find((s) => s.species === a.mon);
  return <div class="rule">{a.do !== 'send' && <Who value={a.mon} set={(w) => up({ mon: w || '*' })} own ctx={ctx} />}
    <Sel label={tx`Action`} value={a.do} set={(v) => set({ mon: v === 'send' ? '*' : a.mon, do: v as Act['do'], ...(v === 'move' ? { move: 'attack', target: 'auto' as const } : v === 'avoid' ? { move: 'protect' } : v === 'stay' ? {} : { to: '*' }) })} items={[['move', tx`uses`], ['switch', tx`switches out for`], ['stay', tx`does not switch out`], ['avoid', tx`does not use`], ['send', tx`Replacement`]]} />
    {(a.do === 'move' || a.do === 'avoid') && <MovePick value={a.move ?? '*'} set={(m) => up({ move: m })} mon={a.mon} ctx={ctx} />}
    {a.do === 'move' && <><Sel label={tx`Target`} value={a.target ?? 'auto'} set={(v) => up({ target: v as 'auto', to: v === 'foe' ? '*' : undefined })} items={ctx.dex.profile.activePerSide > 1 ? TARGETS : TARGETS.filter((t) => t[0] === 'auto')} />{a.target === 'foe' && <Who value={a.to ?? '*'} set={(w) => up({ to: w || '*' })} own={false} ctx={ctx} />}
      {ctx.dex.profile.mega && (a.mega !== undefined || !own || ctx.dex.megas.some((m) => m.item === own.item)) && <Sel label="Mega" value={a.mega === undefined ? '' : a.mega ? 'yes' : 'no'} set={(v) => up({ mega: v === '' ? undefined : v === 'yes' })} items={[['', tx`Mega: the AI decides`], ['yes', tx`Mega: now`], ['no', tx`Mega: not yet`]]} />}</>}
    {(a.do === 'switch' || a.do === 'send') && <Who value={a.to ?? '*'} set={(w) => up({ to: w || '*' })} own ctx={ctx} />}
    <button type="button" class="x" aria-label={tx`Remove action`} title={tx`Remove action`} onClick={drop}><X size={16} /></button></div>;
}

const WhoList = ({ label, list, set, ctx }: { label: string; list: string[]; set: (l: string[]) => void; ctx: Ctx }) => <div class="col" style="gap:8px"><span class="small dim">{label}</span>{list.map((w, i) => <div class="rule" key={i}><Who value={w} set={(v) => set(list.map((x, k) => (k === i ? v || '*' : x)))} own={false} ctx={ctx} /><button type="button" class="x" aria-label={tx`Remove`} title={tx`Remove`} onClick={() => set(list.filter((_, k) => k !== i))}><X size={16} /></button></div>)}<div><Btn tiny onClick={() => set([...list, '*'])}><Plus size={14} />{tx`Add`}</Btn></div></div>;

// ---- starting points, made from what the team can really do
const id = () => Math.random().toString(36).slice(2, 10);
const base = (name: string, x: Partial<Tactic>): Tactic => ({ id: id(), name, on: true, chance: 25, margin: null, keep: true, foeAll: [], foeAny: [], foeNone: [], lead: [], back: [], steps: [], ...x });
function starters(team: any[]): { name: string; note: string; make: () => Tactic }[] {
  const has = (...ms: string[]) => { for (const m of ms) { const s = team.find((x) => x.moves.includes(m)); if (s) return { mon: s.species as string, move: m }; } return null; };
  const a = team[0]?.species ?? '*', b = team[1]?.species ?? '*', set = has('Tailwind', 'Trick Room', 'Fake Out', 'Rain Dance', 'Sunny Day', 'Reflect', 'Light Screen', 'Swords Dance', 'Nasty Plot', 'Calm Mind') ?? { mon: a, move: team[0]?.moves[0] ?? 'attack' }, mate = team.find((s) => s.species !== set.mon)?.species ?? '*';
  const lead = [set.mon, mate].filter((x) => x !== '*');
  return [
    { name: tx`Lead`, note: tx`Which Pokémon start, in general or against certain teams`, make: () => base(tx`My lead`, { lead: [a, b].filter((x) => x !== '*') }) },
    { name: tx`Plan by turns`, note: tx`Turn 1 this, turn 2 that`, make: () => base(tx`${set.move} opening`, { lead, steps: [{ when: [{ k: 'turn', min: 1, max: 1 }], do: [{ mon: set.mon, do: 'move', move: set.move, target: 'auto' }], once: true }, { when: [{ k: 'turn', min: 2, max: 2 }], do: [{ mon: mate, do: 'move', move: 'attack', target: 'weakest' }], once: true }] }) },
    { name: tx`Answer to an opponent`, note: tx`If this is out, do that`, make: () => base(tx`Answer`, { steps: [{ when: [{ k: 'mon', side: 'foe', mon: '*', at: 'field' }], do: [{ mon: a, do: 'move', move: 'attack', target: 'foe', to: '*' }], once: false }] }) },
    { name: tx`Hit your own partner`, note: tx`To trigger an ability, an item or a boost`, make: () => { const hit = has('Beat Up', 'Surf', 'Earthquake', 'Discharge', 'Bulldoze', 'Lava Plume'), s = team.find((x) => x.species === hit?.mon) ?? team[0]; return base(tx`Hit the partner`, { steps: [{ when: [{ k: 'turn', min: 1, max: 1 }, ...(b !== '*' ? [{ k: 'mon', side: 'own', mon: s?.species === b ? a : b, at: 'field' } as Cond] : [])], do: [{ mon: s?.species ?? '*', do: 'move', move: hit?.move ?? 'attack', target: 'ally' }], once: true }] }); } },
    { name: tx`Emergency switch`, note: tx`Save a Pokémon before it faints`, make: () => base(tx`Save ${a}`, { steps: [{ when: [{ k: 'mon', side: 'own', mon: a, at: 'field', hpMin: 1, hpMax: 35 }], do: [{ mon: a, do: 'switch', to: '*' }], once: true }] }) },
    { name: tx`Empty`, note: tx`Build everything yourself`, make: () => base(tx`New tactic`, {}) },
  ];
}

// ---- the page
export function Tactics({ id: given }: { id?: number }) {
  const { data: list } = useCall<any[]>('teams.list'), tid = given ?? list?.[0]?.id, { data: t, error, reload } = useCall(tid ? 'teams.get' : 'app.info', { id: tid }, [tid]), dex = useDex();
  const [ts, setTs] = useState<Tactic[] | null>(null), [saved, setSaved] = useState(''), [sel, setSel] = useState<string | null>(null), [info, setInfo] = useState<any[]>([]), [busy, act] = useAct(), [test, setTest] = useState<any>(null), [show, setShow] = useState<any>(null), [seed, setSeed] = useState(1);
  useEffect(() => { if (t?.tactics) { const l = t.tactics.map(({ gaps: _, ...x }: any) => x); setTs(l); setSaved(JSON.stringify(l)); setSel((s) => (l.some((x: Tactic) => x.id === s) ? s : l[0]?.id ?? null)); } }, [t]);
  const now = JSON.stringify(ts), dirty = ts !== null && now !== saved, i = ts?.findIndex((x) => x.id === sel) ?? -1, x = i >= 0 ? ts![i] : null, one = JSON.stringify(x && { ...x, name: '', chance: 0, on: true });
  useEffect(() => { if (!ts?.length || !tid) return; let off = false; const h = setTimeout(() => api('tactics.check', { id: tid, tactics: ts }).then((r) => !off && setInfo(r.info)).catch(() => {}), 300); return () => { off = true; clearTimeout(h); }; }, [now, tid]);
  useEffect(() => { setTest(null); setShow(null); }, [sel, one]);
  if (list && !list.length) return <Page title={tx`Tactics`}><Empty title={tx`No team yet`}><Btn main onClick={() => go('import')}>{tx`Import a team`}</Btn></Empty></Page>;
  if (!t?.team || !dex || !ts) return <Page title={tx`Tactics`}><Err text={error} />{!error && <Wait />}</Page>;
  const ctx: Ctx = { dex, team: t.team }, up = (p: Partial<Tactic>) => setTs(ts.map((y, k) => (k === i ? { ...y, ...p } : y))), P = dex.profile, add = (n: Tactic) => { setTs([...ts, n]); setSel(n.id); };
  const step = (k: number, p: Partial<Step>) => up({ steps: x!.steps.map((s, q) => (q === k ? { ...s, ...p } : s)) }), problem = info[i]?.problem, gaps: string[] = info[i]?.gaps ?? [], full = ts.length >= 32;
  const slots = (key: 'lead' | 'back', n: number, none: string) => Array.from({ length: n }, (_, k) => <Who key={k} value={x![key][k] ?? ''} none={none} set={(w) => { const l = Array.from({ length: n }, (_, q) => x![key][q] ?? ''); l[k] = w; up({ [key]: l.filter(Boolean) }); }} own ctx={ctx} />);
  const save = () => act(async () => { await api('tactics.save', { id: tid, tactics: ts }); toast(tx`Tactics saved. The next run plays them.`); reload(); });
  return <Page title={tx`Tactics`} sub={tx`Leads and plays the AI should try with this team, now and then or always. The rest of each game stays its own decision.`} actions={<><select aria-label="Team" value={tid} onChange={(e) => go(`taktik/${e.currentTarget.value}`)}>{list?.map((y) => <option key={y.id} value={y.id}>{y.name}</option>)}</select><Btn main disabled={busy || !dirty} onClick={save}>{dirty ? tx`Save tactics` : tx`Saved`}</Btn></>}>
    <Lists dex={dex} />
    <Panel title={ts.length ? tx`Add a tactic` : tx`Start with one of these`}><div class="row" style="align-items:stretch">{starters(t.team).map((s) => <button type="button" class="opt card" key={s.name} disabled={full} onClick={() => add(s.make())}><b>{s.name}</b><span>{s.note}</span></button>)}</div></Panel>
    {ts.length > 0 && <div class="tac"><div class="col" style="gap:6px">{ts.map((y, k) => <button type="button" class="opt card" key={y.id} aria-pressed={y.id === sel} onClick={() => setSel(y.id)}><b>{y.name}</b><span>{y.on ? tx`In ${y.chance}% of fitting games` : tx`Off`}{info[k]?.problem || info[k]?.gaps?.length ? <span class="lose">, {tx`check this`}</span> : ''}</span></button>)}</div>
      {x && <div class="col gap-l" key={x.id}><Panel><div class="row" style="justify-content:space-between"><input aria-label="Name" class="title" value={x.name} onInput={(e) => up({ name: e.currentTarget.value })} /><div class="row"><label class="c"><input type="checkbox" checked={x.on} onChange={(e) => up({ on: e.currentTarget.checked })} />{tx`Active`}</label><Btn tiny disabled={full} onClick={() => add({ ...structuredClone(x), id: id(), name: tx`${x.name} (copy)` })}><Copy size={14} />{tx`Copy`}</Btn><Btn tiny bad onClick={() => { setTs(ts.filter((_, k) => k !== i)); setSel(ts[i + 1]?.id ?? ts[i - 1]?.id ?? null); }}><Trash2 size={14} />{tx`Remove`}</Btn></div></div>
        {problem && <Err text={problem} />}{gaps.map((g) => <Err key={g} text={g} />)}
        <div class="grid g2"><label class="f">{tx`How often: in ${x.chance}% of the games it fits`}<input type="range" min="1" max="100" value={x.chance} onInput={(e) => up({ chance: Number(e.currentTarget.value) })} /></label>
          <div class="col" style="gap:8px"><span class="small dim">{tx`When the AI sees something better`}</span><div class="rule"><Sel label={tx`When the AI sees something better`} value={x.margin === null ? '' : 'm'} set={(v) => up({ margin: v ? 5 : null })} items={[['', tx`play the tactic anyway`], ['m', tx`skip it if it costs more than`]]} />{x.margin !== null && <><Num label={tx`Points of win chance`} value={x.margin} set={(v) => up({ margin: v })} min={0} max={100} /><span>{tx`points of win chance`}</span></>}</div></div></div>
        <label class="c"><input type="checkbox" checked={x.keep} onChange={(e) => up({ keep: e.currentTarget.checked })} />{tx`The lab must keep the Pokémon and moves this tactic needs`}</label></Panel>
        <Panel title={tx`Lead and back`} side={tx`Leave “None” and the AI chooses`}><div class="grid g2"><div class="col" style="gap:8px"><span class="small dim">{tx`Starts`}</span><div class="rule">{slots('lead', P.activePerSide, tx`None`)}</div></div><div class="col" style="gap:8px"><span class="small dim">{tx`Comes along in the back`}</span><div class="rule">{slots('back', P.pick - P.activePerSide, tx`None`)}</div></div></div></Panel>
        <Panel title={tx`Against whom`} side={x.foeAll.length + x.foeAny.length + x.foeNone.length ? tx`Checked against the opposing team of six` : tx`Against everyone`}><div class="grid g3"><WhoList label={tx`All of these on their team`} list={x.foeAll} set={(l) => up({ foeAll: l })} ctx={ctx} /><WhoList label={tx`At least one of these`} list={x.foeAny} set={(l) => up({ foeAny: l })} ctx={ctx} /><WhoList label={tx`None of these`} list={x.foeNone} set={(l) => up({ foeNone: l })} ctx={ctx} /></div></Panel>
        {x.steps.map((s, k) => <Panel key={k} title={tx`Step ${k + 1}`} side={<><Btn tiny disabled={!k} aria-label={tx`Move step up`} title={tx`Move step up`} onClick={() => { const l = [...x.steps]; [l[k - 1], l[k]] = [l[k], l[k - 1]]; up({ steps: l }); }}><ArrowUp size={14} /></Btn><Btn tiny disabled={k === x.steps.length - 1} aria-label={tx`Move step down`} title={tx`Move step down`} onClick={() => { const l = [...x.steps]; [l[k + 1], l[k]] = [l[k], l[k + 1]]; up({ steps: l }); }}><ArrowDown size={14} /></Btn><Btn tiny onClick={() => up({ steps: [...x.steps.slice(0, k + 1), structuredClone(s), ...x.steps.slice(k + 1)] })}><Copy size={14} />{tx`Copy`}</Btn><Btn tiny bad onClick={() => up({ steps: x.steps.filter((_, q) => q !== k) })}><Trash2 size={14} />{tx`Remove`}</Btn></>}><p>{stepText(s)}</p>
          <div class="col" style="gap:8px"><div class="row small dim"><span>{tx`When`}</span>{s.when.length > 1 && <Sel label={tx`Link between conditions`} value={s.any ? 'any' : 'all'} set={(v) => step(k, { any: v === 'any' })} items={[['all', tx`all of these are true`], ['any', tx`one of these is true`]]} />}</div>{s.when.map((c, q) => <CondRow key={q} c={c} ctx={ctx} set={(n) => step(k, { when: s.when.map((o, z) => (z === q ? n : o)) })} drop={() => step(k, { when: s.when.filter((_, z) => z !== q) })} />)}<div><Btn tiny disabled={s.when.length >= 12} onClick={() => step(k, { when: [...s.when, fresh('mon:foe')] })}><Plus size={14} />{tx`Condition`}</Btn></div></div>
          <div class="col" style="gap:8px"><span class="small dim">{tx`Then`}</span>{s.do.map((a, q) => <ActRow key={q} a={a} ctx={ctx} set={(n) => step(k, { do: s.do.map((o, z) => (z === q ? n : o)) })} drop={() => step(k, { do: s.do.filter((_, z) => z !== q) })} />)}<div class="row">{s.do.length < P.activePerSide && <Btn tiny onClick={() => step(k, { do: [...s.do, { mon: t.team.find((m: any) => !s.do.some((a) => a.mon === m.species))?.species ?? '*', do: 'move', move: 'attack', target: 'auto' }] })}><Plus size={14} />{s.do.length ? tx`Action for the partner` : tx`Action`}</Btn>}<label class="c small"><input type="checkbox" checked={s.once !== false} onChange={(e) => step(k, { once: e.currentTarget.checked })} />{tx`Only once per game`}</label></div></div></Panel>)}
        <div class="row"><Btn disabled={x.steps.length >= 24} onClick={() => up({ steps: [...x.steps, { when: [{ k: 'turn', min: Math.min(120, x.steps.length + 1), max: Math.min(120, x.steps.length + 1) }], do: [], once: true }] })}><Plus size={17} />{tx`Add a step`}</Btn></div>
        <Panel title={tx`Does it work?`} side={tx`Played against real teams from the training group`}>{t.open ? <p class="dim">{tx`Test games need a complete team. Start a run first and the lab fills in the open spots.`}</p> : <><div class="row"><Btn disabled={busy || !!problem} onClick={() => act(async () => setTest(await api('tactics.test', { id: tid, tactic: x })))}><FlaskConical size={16} />{tx`Compare with and without`}</Btn><Btn disabled={busy || !!problem} onClick={() => act(async () => { setShow(await api('tactics.watch', { id: tid, tactic: x, seed })); setSeed(seed + 1); })}><Eye size={16} />{show ? tx`Watch another game` : tx`Watch a game`}</Btn>{busy && <span class="small dim">{tx`Playing …`}</span>}</div><Progress id="tactic-test" />
          {test && <Result r={test} x={x} />}{show && <Game g={show} team={t.team} x={x} dex={dex} />}</>}</Panel></div>}</div>}
  </Page>;
}

function Result({ r, x }: { r: any; x: Tactic }) {
  if (!r.opponents) return <p>{tx`None of the ${r.of} training opponents fits “Against whom”, so there is nothing to compare.`}</p>;
  const d = r.diff, sure = Math.abs(d.z) > 1.96 && r.used > 0;
  return <div class="col"><div class="grid g2"><div><p class="small dim">{tx`With the tactic in every fitting game`}</p><Rate r={r.withIt.rate} se={r.withIt.se} mark={r.without.rate} /></div><div><p class="small dim">{tx`Without it, same games`}</p><Rate r={r.without.rate} se={r.without.se} /></div></div>
    <p>{!r.used ? tx`The tactic never came up. Its conditions were not met in any game.` : sure ? (d.diff > 0 ? tx`It helps: ${pts(d.diff)} points, ±${nf(196 * d.se, 1)}.` : tx`It costs wins: ${pts(d.diff)} points, ±${nf(196 * d.se, 1)}. Playing it rarely keeps the price small.`) : tx`No proven difference: ${pts(d.diff)} points, ±${nf(196 * d.se, 1)}.`}</p>
    <p class="small dim">{tx`It came up in ${nf(r.used)} of ${nf(r.force)} games against ${r.opponents} of ${r.of} opponents.`} {x.steps.map((_, i) => tx`Step ${i + 1}: ${nf(r.steps[i] ?? 0)} games.`).join(' ')}</p></div>;
}

function Game({ g, team, x, dex }: { g: any; team: any[]; x: Tactic; dex: Dex }) {
  if (g.none) return <p>{tx`The tactic never came up in ${nf(g.games)} games. Check its conditions.`}</p>;
  const n = g.active, names = (ids: number[], l: any[]) => ids.map((k) => l[k]?.species).filter(Boolean);
  return <div class="col"><p>{g.winner === 'me' ? tx`Won in ${g.turns} turns.` : g.winner === 'foe' ? tx`Lost in ${g.turns} turns.` : tx`A draw after ${g.turns} turns.`} {tx`One game shows how the tactic is played, not how good it is.`}</p><Names list={g.foe.team.map((s: any) => s.species)} dex={dex} />
    <div class="log"><div><time>Start</time><span>{tx`You lead with ${names(g.plans[0].slice(0, n), team).join(tx` and `)}, the opponent with ${names(g.plans[1].slice(0, n), g.foe.team).join(tx` and `)}.`}{x.lead.length > 0 && g.played && <> <span class="tag">{tx`Tactic`}</span></>}</span></div>{g.steps.map((s: any, i: number) => <div key={i}><time>{tx`Turn ${s.turn}`}</time><span>{s.me && <>{tx`You: ${actionText(s.me.action) || '–'}`} {s.me.by?.map((b: number[]) => <span class="tag" key={b[1]}>{tx`Step ${b[1] + 1}`}</span>)}<br /></>}<span class="dim">{s.foe ? tx`Opponent: ${actionText(s.foe.action) || '–'}` : ''}</span></span></div>)}</div></div>;
}

/** What a run measured about its tactics. */
export const Played = ({ list }: { list: any[] }) => <Panel title={tx`Your tactics in this run`} side={tx`Counted in games of the best team against training opponents`}><div class="scroll"><table><thead><tr><th>{tx`Tactic`}</th><th class="n">{tx`Set to`}</th><th class="n">{tx`Games it was played in`}</th><th>{tx`Win rate in those games`}</th><th>{tx`Steps`}</th></tr></thead><tbody>{list.map((t, i) => { const p = t.games ? t.wins / t.games : 0; return <tr key={i}><td><b>{t.name}</b></td><td class="n">{pc(t.chance / 100, 0)}</td><td class="n">{nf(t.games)}</td><td>{t.games ? <Rate r={p} se={Math.sqrt(Math.max(p * (1 - p), 0.01) / t.games)} /> : <span class="dim">{tx`Not played yet`}</span>}</td><td class="small dim">{t.steps.filter((_: number, k: number) => k < 24).map((n: number, k: number) => (n ? tx`${k + 1}: ${nf(n)}` : '')).filter(Boolean).join(', ')}</td></tr>; })}</tbody></table></div><p class="small dim">{tx`To see whether a tactic helps, compare it with and without on the tactics page. These games differ in opponents and situations.`}</p></Panel>;
