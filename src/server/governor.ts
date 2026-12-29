// Keeps the machine usable. Reads real load from the operating system and
// moves the number of simulation threads and their duty cycle; the engine
// itself always runs below normal priority.
import { tx } from '../core/i18n.ts';
import os from 'node:os';
import fs from 'node:fs';
import { execFile } from 'node:child_process';
import { DATA } from '../core/paths.ts';
import type { Engine } from '../engine/client.ts';
import type { Store } from '../core/db.ts';

export interface Preset { id: string; label: string; target: number; ceiling: number; maxThreads: number; batteryPause: boolean; note: string }
const N = os.availableParallelism();
/** A fifth of the threads stays free: three of sixteen, one of four. */
const BALANCED = Math.max(1, N - Math.max(1, Math.round(N * 0.2)));
export const PRESETS: Preset[] = [
  { id: 'quiet', label: 'Quiet', target: 0.3, ceiling: 0.45, maxThreads: Math.max(1, Math.round(N * 0.3)), batteryPause: true, note: 'For working alongside, with quiet fans' },
  { id: 'balanced', label: 'Balanced', target: 0.8, ceiling: 0.9, maxThreads: BALANCED, batteryPause: true, note: 'Default: high speed while the PC stays responsive' },
  { id: 'performance', label: 'Performance', target: 0.85, ceiling: 0.9, maxThreads: Math.max(1, N - 1), batteryPause: false, note: "For when you don't need the PC right now" },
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
    this.cfg = { preset: String(n.preset ?? 'custom'), ceiling: num(n.ceiling, 0.15, 0.95, 0.9), target: 0, maxThreads: Math.round(num(n.maxThreads, 1, N, BALANCED)), maxRamShare: num(n.maxRamShare, 0.4, 0.95, 0.85), batteryPause: !!n.batteryPause, batteryThreads: Math.round(num(n.batteryThreads, 1, N, 4)) };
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
    const free = this.free() / os.totalmem();
    const bat = this.battery?.present && this.battery.charging === false;
    this.paused = bat && this.cfg.batteryPause ? tx`On battery` : 1 - free > this.cfg.maxRamShare + 0.08 ? tx`Memory almost full` : null;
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
    if (this.busy) return;
    this.busy = true;
    if (process.platform !== 'win32') return this.unix();
    const pid = this.e.pid ?? 0, first = this.gpu === null;
    const ps = `$b=Get-CimInstance Win32_Battery -EA SilentlyContinue|Select -First 1; $p=Get-Process -Id ${pid} -EA SilentlyContinue; $d=(Get-PSDrive ${DATA[0]}).Free; ${first ? '$g=(Get-CimInstance Win32_VideoController|Select -First 1).Name;' : ''} @{b=if($b){@($b.BatteryStatus,$b.EstimatedChargeRemaining)}else{$null};c=$p.CPU;m=$p.WorkingSet64;d=$d;g=$g}|ConvertTo-Json -Compress`;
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

  private unix(): void {
    const mac = process.platform === 'darwin', sh = (cmd: string, args: string[]) => new Promise<string>((ok) => { execFile(cmd, args, { timeout: 5000 }, (e, out) => ok(e ? '' : out)); });
    void (async () => {
      const ps = (await sh('ps', ['-o', 'rss=,time=', '-p', String(this.e.pid ?? 0)])).trim().match(/^(\d+)\s+(?:(\d+)-)?([\d:.]+)$/);
      if (ps) {
        const s = ps[3].split(':').reduce((a, x) => a * 60 + Number(x), 0) + 86400 * Number(ps[2] ?? 0), t = Date.now();
        this.engineRam = Number(ps[1]) * 1024;
        if (this.enginePrev && s >= this.enginePrev.s) this.engineCpu = Math.min(1, (s - this.enginePrev.s) / ((t - this.enginePrev.t) / 1000) / N);
        this.enginePrev = { t, s };
      }
      this.disk = await fs.promises.statfs(DATA).then((d) => d.bavail * d.bsize, () => null);
      if (mac) {
        const b = await sh('pmset', ['-g', 'batt']), pct = b.match(/(\d+)%/);
        this.battery = pct ? { present: true, charging: !b.includes('Battery Power'), percent: Number(pct[1]) } : { present: false, charging: null, percent: null };
        // macOS keeps files in memory it can drop at any time; that is free memory too.
        const v = await sh('vm_stat', []), page = Number(v.match(/page size of (\d+)/)?.[1] ?? 0), n = (k: string) => Number(v.match(new RegExp(`${k}:\\s+(\\d+)`))?.[1] ?? 0);
        if (page) this.macFree = page * (n('Pages free') + n('Pages inactive') + n('Pages speculative') + n('Pages purgeable'));
      } else {
        const dir = '/sys/class/power_supply', bat = fs.existsSync(dir) ? fs.readdirSync(dir).find((x) => x.startsWith('BAT')) : undefined, f = (k: string) => { try { return fs.readFileSync(`${dir}/${bat}/${k}`, 'utf8').trim(); } catch { return ''; } };
        this.battery = bat ? { present: true, charging: f('status') !== 'Discharging', percent: Number(f('capacity')) || null } : { present: false, charging: null, percent: null };
      }
    })().catch(() => {}).finally(() => { this.busy = false; });
  }
  private macFree: number | null = null;
  private free(): number { return process.platform === 'darwin' ? this.macFree ?? os.totalmem() / 2 : os.freemem(); }

  read(): Reading {
    const c = os.cpus();
    return { cpu: this.smooth, own: this.engineCpu, threads: this.threads, duty: this.duty, ram: 1 - this.free() / os.totalmem(), ramFree: this.free(), ownRam: this.engineRam + process.memoryUsage().rss, battery: this.battery, temperature: null, paused: this.paused, cores: N, model: c[0]?.model.trim() ?? '', gpu: this.gpu, diskFree: this.disk };
  }
}
