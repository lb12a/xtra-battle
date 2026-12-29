// What the laboratory has learned about teams so far: a Bayesian linear model
// from team features to win rate, one output per opponent archetype group.
// All outputs share one precision matrix, so an update costs one rank-1 step.
import { hash32, type Rng } from '../core/rng.ts';
import type { FormatData } from '../core/formats.ts';
import { megaOf, statOf } from '../core/formats.ts';
import { toID } from '../core/ps.ts';
import { setRoles } from '../meta/archetype.ts';
import type { Team } from '../core/types.ts';

export const DIM = 384;

/** Hashed features with signs, so colliding ones average out. */
export function features(f: FormatData, team: Team): Float64Array {
  const x = new Float64Array(DIM);
  x[0] = 1;
  const add = (k: string, v: number) => { const h = hash32(k); x[1 + ((h >>> 1) % (DIM - 1))] += h & 1 ? v : -v; };
  const ids = team.map((s) => toID(s.species)).sort();
  for (let i = 0; i < ids.length; i++) {
    add(`s:${ids[i]}`, 1);
    for (let j = i + 1; j < ids.length; j++) add(`p:${ids[i]}+${ids[j]}`, 0.45);
  }
  const roles = new Map<string, number>(), types = new Map<string, number>();
  let fast = 0, slow = 0;
  for (const s of team) {
    const id = toID(s.species);
    add(`i:${id}:${toID(s.item)}`, 0.5);
    add(`a:${id}:${toID(s.ability)}`, 0.3);
    add(`n:${id}:${s.nature}`, 0.2);
    for (const m of s.moves) add(`m:${id}:${toID(m)}`, 0.35);
    const spe = statOf(f, s, 'spe');
    if (spe >= 140) fast++; else if (spe <= 80) slow++;
    add(`v:${id}:${Math.round(spe / 12)}`, 0.2);
    for (const r of setRoles(f, s)) roles.set(r, (roles.get(r) ?? 0) + 1);
    for (const t of f.dex.species.get(megaOf(f, s) ?? s.species).types) types.set(t, (types.get(t) ?? 0) + 1);
  }
  for (const [r, n] of roles) add(`r:${r}:${Math.min(n, 3)}`, 0.5);
  for (const [t, n] of types) add(`t:${t}:${Math.min(n, 3)}`, 0.25);
  add(`fast:${fast}`, 0.4); add(`slow:${slow}`, 0.4);
  return x;
}

export class Surrogate {
  readonly outputs: number;
  /** Covariance (inverse precision), kept directly by Sherman-Morrison. */
  P: Float64Array;
  /** Right-hand sides, one per output. */
  B: Float64Array;
  n = 0;
  /** Running error of its own predictions before each update. */
  err = 0; errBase = 0;
  mean = 0.5;

  constructor(outputs: number, prior = 0.012) {
    this.outputs = outputs;
    this.P = new Float64Array(DIM * DIM);
    this.B = new Float64Array(DIM * outputs);
    for (let i = 0; i < DIM; i++) this.P[i * DIM + i] = i === 0 ? 1 : prior;
  }

  private px(x: Float64Array): Float64Array {
    const out = new Float64Array(DIM), nz: number[] = [];
    for (let j = 0; j < DIM; j++) if (x[j]) nz.push(j);
    for (let i = 0; i < DIM; i++) { let s = 0; const r = i * DIM; for (const j of nz) s += this.P[r + j] * x[j]; out[i] = s; }
    return out;
  }

  /** `y` per output (deviation from the running mean is modelled), with the
   *  number of games behind it. */
  learn(x: Float64Array, y: number[], games: number): void {
    const noise = 0.25 / Math.max(1, games) + 0.0006;
    const Px = this.px(x);
    const guess = this.predict(x)[0];
    this.err = 0.97 * this.err + 0.03 * (guess - y[0]) ** 2;
    this.errBase = 0.97 * this.errBase + 0.03 * (this.mean - y[0]) ** 2;
    this.mean += (y[0] - this.mean) / Math.min(200, this.n + 1);
    let q = noise;
    for (let i = 0; i < DIM; i++) q += x[i] * Px[i];
    for (let i = 0; i < DIM; i++) { const a = Px[i] / q; if (!a) continue; const r = i * DIM; for (let j = 0; j < DIM; j++) this.P[r + j] -= a * Px[j]; }
    for (let o = 0; o < this.outputs; o++) { const v = (y[o] - 0.5) / noise; for (let i = 0; i < DIM; i++) if (x[i]) this.B[o * DIM + i] += v * x[i]; }
    this.n++;
  }

  predict(x: Float64Array): number[] {
    const Px = this.px(x);
    return Array.from({ length: this.outputs }, (_, o) => { let s = 0.5; for (let i = 0; i < DIM; i++) s += Px[i] * this.B[o * DIM + i]; return s; });
  }

  /** Mean and uncertainty of the overall output. */
  belief(x: Float64Array): { mean: number; sd: number; by: number[] } {
    const Px = this.px(x);
    let v = 0;
    for (let i = 0; i < DIM; i++) v += x[i] * Px[i];
    const by = Array.from({ length: this.outputs }, (_, o) => { let s = 0.5; for (let i = 0; i < DIM; i++) s += Px[i] * this.B[o * DIM + i]; return s; });
    return { mean: by[0], sd: Math.sqrt(Math.max(1e-9, v)), by };
  }

  /** Share of the variation between teams it predicts before seeing them. */
  skill(): number | null { return this.n < 40 || !this.errBase ? null : Math.max(-1, 1 - this.err / this.errBase); }

  /** Loosens old knowledge a little: the opponents and the AI change. */
  forget(rate: number): void { for (let i = 0; i < DIM; i++) this.P[i * DIM + i] += rate; }

  save(): any { return { outputs: this.outputs, n: this.n, err: this.err, errBase: this.errBase, mean: this.mean, P: b64(Float32Array.from(this.P)), B: b64(Float32Array.from(this.B)) }; }
  static restore(j: any): Surrogate {
    const s = new Surrogate(j.outputs);
    s.P = Float64Array.from(f32(j.P)); s.B = Float64Array.from(f32(j.B));
    if (s.P.length !== DIM * DIM) throw new Error('model size changed');
    Object.assign(s, { n: j.n, err: j.err, errBase: j.errBase, mean: j.mean });
    // Rounding must not cost symmetry.
    for (let i = 0; i < DIM; i++) for (let k = 0; k < i; k++) s.P[k * DIM + i] = s.P[i * DIM + k];
    return s;
  }
}
const b64 = (a: Float32Array): string => Buffer.from(a.buffer, a.byteOffset, a.byteLength).toString('base64');
const f32 = (s: string): Float32Array => { const b = Buffer.from(s, 'base64'); return new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength)); };

/** Which kinds of change pay off. Discounted, so what worked an hour ago
 *  does not lock the search in. */
export class Bandit {
  arms: Record<string, { a: number; b: number; tries: number; wins: number }> = {};
  readonly decay: number;
  constructor(decay = 0.985) { this.decay = decay; }
  private arm(k: string) { return (this.arms[k] ??= { a: 1, b: 2, tries: 0, wins: 0 }); }
  draw(rng: Rng, options: [string, number][]): string {
    let best = options[0][0], top = -1;
    for (const [k, prior] of options) {
      if (prior <= 0) continue;
      const x = this.arm(k), v = rng.beta(x.a, x.b) * prior;
      if (v > top) { top = v; best = k; }
    }
    return best;
  }
  reward(k: string, r: number): void {
    const x = this.arm(k);
    x.a = 1 + (x.a - 1) * this.decay + r;
    x.b = 2 + (x.b - 2) * this.decay + (1 - r);
    x.tries++; if (r >= 0.5) x.wins++;
  }
  save(): any { return this.arms; }
  restore(j: any): void { this.arms = j ?? {}; }
}
