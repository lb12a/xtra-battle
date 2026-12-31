// Talks to the Rust worker process. One JSON object per line each way.
import { spawn, type ChildProcess } from 'node:child_process';
import os from 'node:os';
import readline from 'node:readline';
import { ENGINE_EXE } from '../core/paths.ts';

export interface MatchupSpec { a: number; b: number; n: number; seed: number; planA?: number[]; planB?: number[] }
export interface MatchupResult {
  a: number; b: number; w: number; l: number; t: number; unfinished: number; errors: number; turns: number;
  ownPlans?: [number[], number[], number, number][];
  foePlans?: [number[], number[], number, number][];
  leads?: [number[], number[], number, number][];
  /** [foe id, move, own id, count, mean HP share before the hit, from full HP] */
  lost?: [number, string, number, number, number, number][];
  won?: [number, string, number, number][];
  dealt?: number[];
  brought?: [number, number][];
  alive?: number[];
  speed?: [number, number][][];
  lostSeeds?: number[];
  /** By tactic: games in force, wins, losses, ties of those it was played in, and in how many each step came up. */
  tactics?: [number, number, number, number, number[]][];
  preview?: ({ value: number; own: [number[], number][]; foe: [number[], number][] } | null)[];
}
export type AgentSpec = string | { kind: string; model?: string };
export interface EvalRequest { format: string; teams: string[]; matchups: MatchupSpec[]; agents: AgentSpec[]; prio?: number; detail?: boolean; /** Tactics of every team `a`; `b` never has any. */ tactics?: object[] }
export interface EvalResult { cancelled: boolean; ms: number; matchups: MatchupResult[] }

export class Engine {
  private child: ChildProcess | null = null;
  private waiting = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; msg: any }>();
  private seq = 0;
  private closing = false;
  private setup: any[] = [];
  private onExit: ((why: string) => void) | null;
  restarts = 0;
  lastError = '';

  constructor(onExit: ((why: string) => void) | null = null) { this.onExit = onExit; this.launch(); }

  get pid(): number | undefined { return this.child?.pid; }

  private launch(): void {
    const c = spawn(ENGINE_EXE, [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    this.child = c;
    try { if (c.pid) os.setPriority(c.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* priority is best effort */ }
    readline.createInterface({ input: c.stdout! }).on('line', (l) => {
      let m: any;
      try { m = JSON.parse(l); } catch { return; }
      const w = this.waiting.get(m.id);
      if (!w) return;
      this.waiting.delete(m.id);
      if (m.error) w.reject(new Error(m.error)); else w.resolve(m);
    });
    readline.createInterface({ input: c.stderr! }).on('line', (l) => { this.lastError = l; });
    c.stdin!.on('error', () => {});
    const gone = (why: string) => {
      if (this.child !== c) return;
      this.child = null;
      const open = [...this.waiting.values()];
      this.waiting.clear();
      // Games lost with the process are never counted; the caller re-asks.
      for (const w of open) w.reject(new Error(`engine stopped (${why})`));
      if (!this.closing) {
        this.restarts++;
        this.onExit?.(why);
        setTimeout(() => { if (!this.closing) { this.launch(); for (const m of this.setup) this.send(m).catch(() => {}); } }, Math.min(8000, 250 * 2 ** Math.min(5, this.restarts)));
      }
    };
    c.on('error', (e) => gone(e.message));
    c.on('exit', (code, sig) => gone(`code ${code ?? sig}${this.lastError ? `, ${this.lastError}` : ''}`));
  }

  send<T = any>(msg: any): Promise<T> & { id: number } {
    const id = ++this.seq;
    const p = new Promise<T>((resolve, reject) => {
      if (!this.child?.stdin?.writable) return reject(new Error('engine is not running'));
      this.waiting.set(id, { resolve, reject, msg });
      this.child.stdin.write(`${JSON.stringify({ ...msg, id })}\n`);
    }) as Promise<T> & { id: number };
    p.id = id;
    return p;
  }

  /** Sent now and again after every restart of the process. */
  configure(msg: any): Promise<any> {
    this.setup = this.setup.filter((m) => !(m.op === msg.op && m.name === msg.name));
    this.setup.push(msg);
    return this.send(msg);
  }

  eval(r: EvalRequest): Promise<EvalResult> & { id: number } { return this.send<EvalResult>({ op: 'eval', ...r }); }
  cancel(job: number): void { this.send({ op: 'cancel', job }).catch(() => {}); }

  close(): void {
    this.closing = true;
    this.child?.stdin?.end();
    const c = this.child;
    setTimeout(() => c?.kill(), 1500).unref();
  }
}
