// The moving parts: one round of the lab as a ring, its variants as a race,
// and numbers that count up. Everything is drawn from measured values.
import { tr, tx } from '../src/core/i18n.ts';
import { useEffect, useRef, useState } from 'preact/hooks';
import { nf, pc, pts, useTopic } from './lib.tsx';

const calm = matchMedia('(prefers-reduced-motion: reduce)');
/** Runs from the last measured value to the new one, so it is never ahead. */
export function Count({ v, f = (x) => nf(Math.round(x)), ms = 950 }: { v: number; f?: (x: number) => string; ms?: number }) {
  const [now, set] = useState(v), at = useRef(v);
  useEffect(() => {
    const from = at.current;
    if (from === v) return;
    if (calm.matches || document.hidden) { at.current = v; set(v); return; }
    let id = 0; const t0 = performance.now();
    const step = (t: number) => { const k = Math.min(1, Math.max(0, (t - t0) / ms)); at.current = from + (v - from) * k; set(at.current); if (k < 1) id = requestAnimationFrame(step); };
    id = requestAnimationFrame(step);
    return () => cancelAnimationFrame(id);
  }, [v]);
  return <>{f(now)}</>;
}

const TELL: Record<string, string> = {
  'Preparing': 'Loading opponents and the learned model.',
  'Measuring the original team': 'Your team plays every training opponent. All later results are compared with this.',
  'Completing your team': 'The lab plays different ways to fill your open spots and keeps the strongest.',
  'Designing variants': 'Six islands change the strongest teams, each with its own idea.',
  'Quick test': 'Every new team plays a few battles. The weaker half drops out.',
  'Comparison': 'The remaining teams play on, all against the same opponents.',
  'Deep dive': 'More battles for fewer teams. Luck counts less and less.',
  'Full opponent list': 'The finalists play the whole training list.',
  'Re-measuring the candidate': 'The front-runner starts again from zero, to rule out a lucky streak.',
  'Decision on separate opponents': 'Challenger against best team, on opponents the search has never seen.',
  'Final test on untouched opponents': 'The new best team plays opponents that were kept aside from the start.',
  'Studying losses': 'Which attacks cost the battles? The next variants target exactly that.',
  'Opponents evolve counters': 'Opposing teams adapt to beat your best team. That exposes weak spots.',
};
export const tell = (phase: string): string => tr(TELL[phase] ?? '');

const at = (r: number, deg: number) => { const a = ((deg - 90) * Math.PI) / 180; return `${(180 + r * Math.cos(a)).toFixed(2)} ${(180 + r * Math.sin(a)).toFixed(2)}`; };
const arc = (r: number, a: number, b: number) => `M${at(r, a)}A${r} ${r} 0 ${b - a > 180 ? 1 : 0} 1 ${at(r, b)}`;

export function Ring({ lab, running }: { lab: any; running: boolean }) {
  const [hit, setHit] = useState(false), h = lab.holdout, N = lab.phases.length, W = 360 / N;
  useTopic('event', (d) => { if (d.kind === 'best') { setHit(true); setTimeout(() => setHit(false), 2600); } });
  const best = h ? h.best.rate : lab.best.games ? lab.best.rate : null, orig = h && lab.promotions ? h.original.rate : best, up = h && lab.promotions > 0 && h.diff > 0;
  const gauge = (from: number, to: number, c: string) => <path class="gauge" d={arc(126, 0, 359.99)} pathLength={1} fill="none" stroke={c} stroke-width="7" stroke-dasharray={`${Math.max(0, to - from)} 1`} stroke-dashoffset={-from} />;
  return <div class={`ring ${running ? '' : 'off'} ${hit ? 'hit' : ''}`}>
    <svg viewBox="0 0 360 360" role="img" aria-label={tx`Step: ${tr(lab.phase)}`}>
      <g class="segs" fill="none" stroke-width="24">{lab.phases.map((p: string, i: number) => { const d = arc(163, i * W + 1.8, (i + 1) * W - 1.8), now = p === lab.phase; return <g key={p}><title>{tr(p)}</title><path class={now ? 'track' : lab.trail.includes(p) ? 'seen' : 'track'} d={d} />{now && <path key={`${lab.generation}${p}`} class="fill" d={d} pathLength={1} stroke-dasharray="1 1" stroke-dashoffset={1 - lab.progress} />}{now && <path class="now" d={arc(181, i * W + 1.8, (i + 1) * W - 1.8)} stroke="var(--win)" stroke-width="3" />}</g>; })}</g>
      <path d={arc(126, 0, 359.99)} fill="none" stroke="var(--raise)" stroke-width="7" />
      {best !== null && gauge(0, up ? orig! : best, up ? 'var(--even)' : 'var(--winm)')}{up && gauge(orig!, best!, 'var(--gold)')}
      <g class="scan">{[0, 120, 240].map((a) => <path key={a} d={arc(143, a, a + 26)} fill="none" stroke="var(--winm)" stroke-width="2" />)}</g>
    </svg>
    <div class="mid-text">{best === null ? <p class="dim">{tx`First measurement is running`}</p> : <><span class="rateval"><Count v={best} f={(x) => pc(x)} ms={1200} /></span><p class="small dim">{h ? tx`win rate in the final test` : tx`win rate in training`}</p>{up && <b class="gain">{tx`${pts(h.diff)} points gained`}</b>}</>}</div>
  </div>;
}

const LO = -0.3, HI = 0.15;
export function Race({ lab }: { lab: any }) {
  const x = (d: number) => 100 * ((Math.max(LO, Math.min(HI, d)) - LO) / (HI - LO)), race: any[] = lab.race ?? [], seen = new Map<string, number>();
  if (!race.length) return <p class="dim">{tx`The race starts with the next round.`}</p>;
  const left = race.filter((r) => r.in).length;
  return <div class="col"><div class="race" role="img" aria-label={tx`${left} of ${race.length} variants still in the race`}>
    {lab.islands.map((i: any, k: number) => <div class="lane" key={i.name} style={`grid-row:${k + 1}`}>{tr(i.name)}</div>)}
    <div class="field"><i class="best" style={`left:${x(0)}%`} />{race.map((r) => {
      // Dots that would hide each other step aside within their lane.
      const p = r.games ? x(r.diff) : 2 + 1.7 * race.filter((q) => q.island === r.island).indexOf(r), slot = `${r.island}:${Math.round(p / 2)}`, n = seen.get(slot) ?? 0; seen.set(slot, n + 1);
      return <i key={r.id} class={`dot ${!r.games ? 'wait' : !r.in ? 'out' : r.diff > 0 ? 'up' : ''}`} style={`left:${p.toFixed(2)}%;top:${r.island * 34 + 16 + (n % 3 === 0 ? 0 : n % 3 === 1 ? -8 : 8)}px`} title={r.games ? `${r.text}\n${tx`${pts(r.diff)} points ±${nf(196 * r.se, 1)} after ${nf(r.games)} battles`}` : r.text} />; })}</div>
    <div class="axis"><span style={`left:${x(-0.2)}%`}>−20</span><span style={`left:${x(-0.1)}%`}>−10</span><span style={`left:${x(0)}%;color:var(--ink)`}>{tx`best team`}</span><span style={`left:${x(0.1)}%`}>+10</span></div></div>
    <p class="small dim">{tx`Each dot is a new team. The further right, the more points it wins compared with the best team.`} {tx`${left} of ${race.length} still in the race.`}</p></div>;
}
