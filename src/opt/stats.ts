// Statistics for paired comparisons on shared opponents and seeds.
import type { MatchupResult } from '../engine/client.ts';

export interface Cell { w: number; l: number; t: number; u: number }
export const played = (c: Cell): number => c.w + c.l + c.t;
export const rateOf = (c: Cell): number => (c.w + c.t / 2) / Math.max(1, played(c));
export const cellOf = (m: MatchupResult): Cell => ({ w: m.w, l: m.l, t: m.t, u: m.unfinished + m.errors });

export interface Score { rate: number; se: number; games: number; unfinished: number }

/** Weighted win rate over opponents. Its error counts both the games and the
 *  spread between opponents, since the pool is itself a sample. */
export function score(cells: Map<number, Cell>, w: Map<number, number>): Score {
  let W = 0, s = 0, games = 0, unfinished = 0;
  for (const [id, c] of cells) { const n = played(c), q = w.get(id) ?? 0; unfinished += c.u; if (!n || !q) continue; W += q; s += q * rateOf(c); games += n; }
  if (!W) return { rate: 0.5, se: 0.5, games: 0, unfinished };
  const m = s / W;
  let v = 0;
  for (const [id, c] of cells) { const n = played(c), q = (w.get(id) ?? 0) / W; if (!n || !q) continue; const p = rateOf(c); v += q * q * ((p - m) ** 2 + 0.25 / n); }
  return { rate: m, se: Math.sqrt(v), games, unfinished };
}

export interface Diff { diff: number; se: number; n: number; z: number }
/** a - b on opponents both have met, with the same weights. */
export function paired(a: Map<number, Cell>, b: Map<number, Cell>, w: Map<number, number>): Diff {
  const xs: [number, number][] = [];
  let W = 0;
  for (const [id, c] of a) {
    const d = b.get(id), q = w.get(id) ?? 0;
    if (!d || !q || !played(c) || !played(d)) continue;
    xs.push([q, rateOf(c) - rateOf(d)]);
    W += q;
  }
  if (xs.length < 2 || !W) return { diff: 0, se: 1, n: xs.length, z: 0 };
  const m = xs.reduce((s, [q, d]) => s + q * d, 0) / W;
  const v = xs.reduce((s, [q, d]) => s + (q / W) ** 2 * (d - m) ** 2, 0) * (xs.length / (xs.length - 1));
  const se = Math.sqrt(v) || 1e-6;
  return { diff: m, se, n: xs.length, z: m / se };
}

/** Mean of the worst share of matchups, shrunk because each cell is noisy. */
export function tail(cells: Map<number, Cell>, w: Map<number, number>, share: number): number {
  const xs = [...cells].filter(([id, c]) => played(c) && (w.get(id) ?? 0) > 0).map(([id, c]) => ({ q: w.get(id)!, p: (c.w + c.t / 2 + 1) / (played(c) + 2) })).sort((a, b) => a.p - b.p);
  const W = xs.reduce((s, x) => s + x.q, 0) * share;
  let q = 0, s = 0;
  for (const x of xs) { const t = Math.min(x.q, W - q); if (t <= 0) break; q += t; s += t * x.p; }
  return q ? s / q : 0.5;
}

export const merge = (into: Map<number, Cell>, id: number, c: Cell): void => {
  const x = into.get(id);
  if (x) { x.w += c.w; x.l += c.l; x.t += c.t; x.u += c.u; } else into.set(id, { ...c });
};

/** Wilson interval for a plain share. */
export function wilson(k: number, n: number, z = 1.96): [number, number] {
  if (!n) return [0, 1];
  const p = k / n, d = 1 + (z * z) / n, c = p + (z * z) / (2 * n), h = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
  return [Math.max(0, (c - h) / d), Math.min(1, (c + h) / d)];
}

/** Normal quantile (Acklam), for thresholds that tighten with every attempt. */
export function quantile(p: number): number {
  const a = [-39.6968302866538, 220.946098424521, -275.928510446969, 138.357751867269, -30.6647980661472, 2.50662827745924];
  const b = [-54.4760987982241, 161.585836858041, -155.698979859887, 66.8013118877197, -13.2806815528857];
  const c = [-0.00778489400243029, -0.322396458041136, -2.40075827716184, -2.54973253934373, 4.37466414146497, 2.93816398269878];
  const d = [0.00778469570904146, 0.32246712907004, 2.445134137143, 3.75440866190742];
  if (p < 0.02425) { const q = Math.sqrt(-2 * Math.log(p)); return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1); }
  if (p > 1 - 0.02425) return -quantile(1 - p);
  const q = p - 0.5, r = q * q;
  return ((((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q) / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
}

/** z needed at each of the two looks of the k-th promotion attempt. The first
 *  attempts share `alpha` (6/(pi² k²) of it each). Later ones never get less
 *  than `floor`: a bar that rises for ever would end all progress, and with 1 %
 *  a wrong promotion in a hundred attempts costs next to nothing, since a team
 *  that is clearly worse still fails. Both looks together stay at the level. */
export const promotionZ = (attempt: number, alpha = 0.1, floor = 0.01): number => -quantile(Math.max((alpha * 6) / (Math.PI ** 2 * Math.max(1, attempt) ** 2), floor) / 2);
