// Keeps the machine usable. Reads real load from the operating system and
// moves the number of simulation threads and their duty cycle; the engine
// itself always runs below normal priority.
import os from 'node:os';
import { execFile } from 'node:child_process';
import type { Engine } from '../engine/client.ts';
import type { Store } from '../core/db.ts';

export interface Preset { id: string; label: string; target: number; ceiling: number; maxThreads: number; batteryPause: boolean; note: string }
const N = os.availableParallelism();
export const PRESETS: Preset[] = [
  { id: 'quiet', label: 'Leise', target: 0.3, ceiling: 0.45, maxThreads: Math.max(1, Math.round(N * 0.3)), batteryPause: true, note: 'Für Arbeiten nebenbei und leise Lüfter' },
  { id: 'balanced', label: 'Ausgewogen', target: 0.8, ceiling: 0.9, maxThreads: Math.max(1, N - 3), batteryPause: true, note: 'Standard: viel Leistung, der PC bleibt flüssig' },
  { id: 'performance', label: 'Leistung', target: 0.85, ceiling: 0.9, maxThreads: Math.max(1, N - 1), batteryPause: false, note: 'Wenn der PC gerade nicht gebraucht wird' },
];
export interface GovernorConfig { preset: string; target: number; ceiling: number; maxThreads: number; maxRamShare: number; batteryPause: boolean; batteryThreads: number }
export const DEFAULTS: GovernorConfig = { preset: 'balanced', target: 0.8, ceiling: 0.9, maxThreads: PRESETS[1].maxThreads, maxRamShare: 0.85, batteryPause: true, batteryThreads: Math.max(1, Math.round(N * 0.25)) };

export interface Reading { cpu: number; own: number; threads: number; duty: number; ram: number; ramFree: number; ownRam: number; battery: { present: boolean; charging: boolean | null; percent: number | null } | null; temperature: null; paused: string | null; cores: number; model: string; gpu: string | null; diskFree: number | null }

const times = () => os.cpus().reduce((s, c) => { const t = Object.values(c.times).reduce((a, b) => a + b, 0); return { all: s.all + t, idle: s.idle + c.times.idle }; }, { all: 0, idle: 0 });

export class Governor {
  cfg: GovernorConfig;
  private db: Store; private e: Engine;
  private last = times();
  private threads: number; private duty = 1;
  private smooth = 0;
  private timer: NodeJS.Timeout | null = null;
  private battery: Reading['battery'] = null;
  private engineCpu = 0; private engineRam = 0; private enginePrev: { t: number; s: number } | null = null;
  private gpu: string | null = null; private disk: number | null = null;
  private busy = false; private tick = 0;
  /** Set while simulations must rest (battery, memory). */
  paused: string | null = null;
  active = false;
  history: { t: number; cpu: number; own: number; threads: number }[] = [];

  constructor(db: Store, e: Engine) {
    this.db = db; this.e = e;
    this.cfg = { ...DEFAULTS, ...db.kv<Partial<GovernorConfig>>('governor', {}) };
    this.threads = Math.max(1, Math.round(this.cfg.maxThreads * 0.6));
  }

  start(): void {
    this.apply(); this.slow();
    this.timer = setInterval(() => this.step(), 1500);
    this.timer.unref();
  }
  stop(): void { if (this.timer) clearInterval(this.timer); }

  set(c: Partial<GovernorConfig>): GovernorConfig {
    const p = PRESETS.find((x) => x.id === c.preset);
    const n = { ...this.cfg, ...(p ? { target: p.target, ceiling: p.ceiling, maxThreads: p.maxThreads, batteryPause: p.batteryPause } : {}), ...c };
    const num = (x: unknown, lo: number, hi: number, d: number) => (typeof x === 'number' && Number.isFinite(x) ? Math.min(hi, Math.max(lo, x)) : d);
    // Never the whole machine: 95 % is the highest ceiling anyone can set.
    this.cfg = { preset: String(n.preset ?? 'custom'), ceiling: num(n.ceiling, 0.15, 0.95, 0.9), target: 0, maxThreads: Math.round(num(n.maxThreads, 1, N, N - 3)), maxRamShare: num(n.maxRamShare, 0.4, 0.95, 0.85), batteryPause: !!n.batteryPause, batteryThreads: Math.round(num(n.batteryThreads, 1, N, 4)) };
    this.cfg.target = Math.min(num(n.target, 0.1, 0.92, 0.8), this.cfg.ceiling - 0.03);
    this.threads = Math.min(this.threads, this.cfg.maxThreads);
    this.db.setKv('governor', this.cfg);
    this.apply();
    return this.cfg;
  }

  private apply(): void { this.e.configure({ op: 'config', threads: this.threads, duty: this.duty }).catch(() => {}); }

  private step(): void {
    const now = times(), all = now.all - this.last.all, cpu = all > 0 ? 1 - (now.idle - this.last.idle) / all : 0;
    this.last = now;
    this.smooth = this.smooth ? 0.6 * this.smooth + 0.4 * cpu : cpu;
    if (++this.tick % 8 === 0) this.slow();
    const free = os.freemem() / os.totalmem();
    const bat = this.battery?.present && this.battery.charging === false;
    this.paused = bat && this.cfg.batteryPause ? 'Akkubetrieb' : 1 - free > this.cfg.maxRamShare + 0.08 ? 'Arbeitsspeicher fast voll' : null;
    const cap = bat ? Math.min(this.cfg.batteryThreads, this.cfg.maxThreads) : 1 - free > this.cfg.maxRamShare ? Math.max(1, this.threads - 1) : this.cfg.maxThreads;
    const before = [this.threads, this.duty];
    if (this.active) {
      // Over the ceiling reacts at once, below the target grows slowly.
      if (cpu > this.cfg.ceiling) { if (this.threads > 1) this.threads -= cpu > this.cfg.ceiling + 0.05 ? 2 : 1; else this.duty = Math.max(0.2, this.duty - 0.2); }
      else if (this.smooth > this.cfg.target + 0.03) { if (this.threads > 1) this.threads--; else this.duty = Math.max(0.2, this.duty - 0.1); }
      else if (this.smooth < this.cfg.target - 0.04) { if (this.duty < 1) this.duty = Math.min(1, this.duty + 0.1); else this.threads++; }
    }
    this.threads = Math.max(1, Math.min(cap, this.threads));
    if (before[0] !== this.threads || before[1] !== this.duty) this.apply();
    this.history.push({ t: Date.now(), cpu, own: this.engineCpu, threads: this.threads });
    if (this.history.length > 240) this.history.shift();
  }

  /** Values that need a system query, every twelve seconds. */
  private slow(): void {
    if (this.busy || process.platform !== 'win32') return;
    this.busy = true;
    const pid = this.e.pid ?? 0, first = this.gpu === null;
    const ps = `$b=Get-CimInstance Win32_Battery -EA SilentlyContinue|Select -First 1; $p=Get-Process -Id ${pid} -EA SilentlyContinue; $d=(Get-PSDrive ${process.cwd()[0]}).Free; ${first ? '$g=(Get-CimInstance Win32_VideoController|Select -First 1).Name;' : ''} @{b=if($b){@($b.BatteryStatus,$b.EstimatedChargeRemaining)}else{$null};c=$p.CPU;m=$p.WorkingSet64;d=$d;g=$g}|ConvertTo-Json -Compress`;
    execFile('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], { timeout: 9000, windowsHide: true }, (err, out) => {
      this.busy = false;
      if (err) return;
      try {
        const j = JSON.parse(out);
        // 1 = discharging, 4 and 5 = low; everything else is on mains.
        this.battery = j.b ? { present: true, charging: ![1, 4, 5].includes(j.b[0]), percent: j.b[1] ?? null } : { present: false, charging: null, percent: null };
        if (j.g) this.gpu = j.g;
        this.disk = j.d ?? null; this.engineRam = j.m ?? 0;
        const t = Date.now();
        if (this.enginePrev && typeof j.c === 'number' && j.c >= this.enginePrev.s) this.engineCpu = Math.min(1, (j.c - this.enginePrev.s) / ((t - this.enginePrev.t) / 1000) / N);
        this.enginePrev = { t, s: j.c ?? 0 };
      } catch { /* keep the last reading */ }
    });
  }

  read(): Reading {
    const c = os.cpus();
    return { cpu: this.smooth, own: this.engineCpu, threads: this.threads, duty: this.duty, ram: 1 - os.freemem() / os.totalmem(), ramFree: os.freemem(), ownRam: this.engineRam + process.memoryUsage().rss, battery: this.battery, temperature: null, paused: this.paused, cores: N, model: c[0]?.model.trim() ?? '', gpu: this.gpu, diskFree: this.disk };
  }
}
