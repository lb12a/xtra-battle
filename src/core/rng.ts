/** Small seeded generator; its state can be saved and restored. */
export class Rng {
  s: number;
  constructor(seed: number) { this.s = seed >>> 0; }
  next(): number {
    this.s = (this.s + 0x6d2b79f5) >>> 0;
    let t = this.s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  int(n: number): number { return Math.floor(this.next() * n); }
  chance(p: number): boolean { return this.next() < p; }
  pick<T>(a: readonly T[]): T { return a[this.int(a.length)]; }
  normal(): number { return Math.sqrt(-2 * Math.log(1 - this.next())) * Math.cos(2 * Math.PI * this.next()); }
  shuffle<T>(a: T[]): T[] { for (let i = a.length - 1; i > 0; i--) { const j = this.int(i + 1); [a[i], a[j]] = [a[j], a[i]]; } return a; }
  weighted<T>(a: readonly T[], w: (x: T) => number): T | undefined {
    let s = 0;
    for (const x of a) s += Math.max(0, w(x));
    if (!(s > 0)) return a.length ? this.pick(a) : undefined;
    let r = this.next() * s;
    for (const x of a) { r -= Math.max(0, w(x)); if (r < 0) return x; }
    return a[a.length - 1];
  }
  /** Beta(a, b) through two gamma draws (Marsaglia & Tsang). */
  beta(a: number, b: number): number {
    const g = (k: number): number => {
      if (k < 1) return g(k + 1) * this.next() ** (1 / k);
      const d = k - 1 / 3, c = 1 / Math.sqrt(9 * d);
      for (;;) {
        const x = this.normal(), v = (1 + c * x) ** 3;
        if (v > 0 && Math.log(1 - this.next()) < 0.5 * x * x + d - d * v + d * Math.log(v)) return d * v;
      }
    };
    const x = g(a);
    return x / (x + g(b));
  }
}
export const hash32 = (s: string): number => { let h = 2166136261; for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619); return h >>> 0; };
