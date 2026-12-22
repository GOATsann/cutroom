import { LOCAL_MACHINE, type MachineJobType, type MachineSettings, type RenderMachine } from '../../shared/machines';

/**
 * Where a job runs:
 *
 * - Each job type has an ordered list of machines (Settings > Render machines). A job goes to the first
 *   one that is online and free. An offline machine is skipped and the next one tried. "This computer"
 *   is used only when it is in the list.
 * - Busy (its "run before each job" check exits non-zero, or Cutroom is already running a job there)
 *   is not offline: the job waits for that machine and tries again, never fails. "Also skip machines
 *   that are busy" lets it move down the list instead.
 * - When nothing in the list can take it, the job waits on the first one; Tasks and a notification say
 *   so ("Dev PC is offline, waiting") and it starts by itself when a machine is back (checked every
 *   15 to 60 seconds, and at once when the settings change).
 * - A pinned job ("Render on Dev PC", or Claude's run_on_render_machine) uses only that machine and
 *   waits for it.
 */

export type ProbeResult = 'free' | 'busy' | 'offline';

export type Decision = { go: string } | { wait: string; reason: 'offline' | 'busy' };

/** The rule itself (no waiting, no SSH): probe the list in order and decide. */
export async function decide(order: readonly string[], probe: (id: string) => Promise<ProbeResult>, o: { pinned?: string; skipBusy: boolean }): Promise<Decision> {
  const list = o.pinned ? [o.pinned] : order.length ? order : [LOCAL_MACHINE];
  const seen = new Map<string, ProbeResult>();
  for (const id of list) {
    const s = await probe(id);
    seen.set(id, s);
    if (s === 'free') return { go: id };
    if (s === 'busy' && (!o.skipBusy || o.pinned)) return { wait: id, reason: 'busy' };
    // Offline (or busy and skipped): the next one.
  }
  const first = list[0];
  return { wait: first, reason: seen.get(first) === 'busy' ? 'busy' : 'offline' };
}

export type Placement = { kind: 'local' } | { kind: 'remote'; machine: RenderMachine };

/** The job could not start on that machine because it is busy (a wrapping "run before each job" refused it). */
export class MachineBusyError extends Error {}
/** The machine could not be reached when the job started (nothing ran there yet). */
export class MachineOfflineError extends Error {}

export interface WaitInfo {
  machine: string;
  reason: 'offline' | 'busy';
  /** "Dev PC is offline, waiting" */
  note: string;
}

export interface RouteOptions {
  pinned?: string;
  signal: AbortSignal;
  /** Called with the wait while the job waits, and with null when it starts. */
  onWait?(w: WaitInfo | null): void;
  /** Called with where the job runs once it starts. */
  onPlace?(p: Placement): void;
}

export interface RouterDeps {
  settings(): MachineSettings;
  /** Is the machine reachable, and does its "run before each job" check pass? */
  probeRemote(m: RenderMachine, signal: AbortSignal, type: RouteType): Promise<ProbeResult>;
  /** This computer's check (its "run before each job" command); free when it has none. */
  probeLocal(signal: AbortSignal): Promise<ProbeResult>;
  /** A notification (once per wait). */
  notify?(text: string): void;
  /** How long to wait before checking again (grows from 15 s to 60 s). */
  retryMs?(attempt: number): number;
}

/** "Dev PC is offline, waiting" / "Dev PC is busy, waiting". */
export function waitNote(name: string, reason: 'offline' | 'busy'): string {
  return `${name} is ${reason}, waiting`;
}

/** A job type with a list, or a command Claude pinned to one machine. */
export type RouteType = MachineJobType | 'command';

interface Waiter {
  type: RouteType;
  info: WaitInfo | null;
  wake(): void;
}

export class MachineRouter {
  /** Jobs running on each remote machine now (one at a time per machine). */
  private readonly active = new Map<string, number>();
  /** Machines a wrapped "run before each job" found busy, until this time. */
  private readonly busyUntil = new Map<string, number>();
  private readonly waiters = new Set<Waiter>();
  /** Notifications showing now (one per machine and reason, however many jobs wait on it). */
  private readonly notifiedNow = new Set<string>();
  /** Stops for the jobs running on each machine (removing a machine stops them). */
  private readonly running = new Map<string, Set<AbortController>>();
  /** Seconds per MB of input, end to end, per "machine:type" (this computer: "local:type"), as measured. */
  private readonly speed = new Map<string, number>();

  constructor(private readonly deps: RouterDeps) {}

  private machine(id: string): RenderMachine | null {
    return this.deps.settings().machines.find((m) => m.id === id) ?? null;
  }

  /** A machine's name for messages ("This computer" for this one). */
  nameOf(id: string): string {
    return id === LOCAL_MACHINE ? 'This computer' : (this.machine(id)?.name ?? 'The render machine');
  }

  private async probe(id: string, signal: AbortSignal, type: RouteType): Promise<ProbeResult> {
    if (id === LOCAL_MACHINE) return this.deps.probeLocal(signal);
    const m = this.machine(id);
    if (!m) return 'offline';
    if ((this.active.get(id) ?? 0) > 0) return 'busy';
    if ((this.busyUntil.get(id) ?? 0) > Date.now()) return 'busy';
    return this.deps.probeRemote(m, signal, type);
  }

  /** Jobs waiting now, with why (Claude's list_render_machines and the tests). */
  waiting(): { type: RouteType; info: WaitInfo }[] {
    return [...this.waiters].filter((w) => w.info).map((w) => ({ type: w.type, info: w.info! }));
  }

  /** Settings changed (a machine added, the order changed): waiting jobs look again at once. */
  nudge(): void {
    for (const w of [...this.waiters]) w.wake();
  }

  /** Where a job of this type runs: waits (by the rules above) until a machine can take it, or the signal aborts. */
  async acquire(type: RouteType, o: RouteOptions): Promise<Placement> {
    let attempt = 0;
    let since = 0;
    const waiter: Waiter = { type, info: null, wake: () => undefined };
    this.waiters.add(waiter);
    try {
      for (;;) {
        if (o.signal.aborted) throw new Error('Cancelled.');
        const s = this.deps.settings();
        if (o.pinned && o.pinned !== LOCAL_MACHINE && !this.machine(o.pinned)) throw new Error('That render machine is not in Settings any more.');
        const d = await decide(type === 'command' ? [] : s.order[type], (id) => this.probe(id, o.signal, type), { pinned: o.pinned, skipBusy: s.skipBusy });
        if (o.signal.aborted) throw new Error('Cancelled.');
        if ('go' in d) {
          this.setInfo(waiter, null);
          o.onWait?.(null);
          if (d.go === LOCAL_MACHINE) return { kind: 'local' };
          const m = this.machine(d.go);
          if (m) {
            this.active.set(m.id, (this.active.get(m.id) ?? 0) + 1);
            return { kind: 'remote', machine: m };
          }
          continue;
        }
        since ||= Date.now();
        const name = this.nameOf(d.wait);
        const minutes = Math.floor((Date.now() - since) / 60_000);
        // A machine busy for a long time says so (it may be stuck, or its check may be wrong).
        const note = d.reason === 'busy' && minutes >= 10 ? `${name} has been busy for over ${minutes} minutes, waiting` : waitNote(name, d.reason);
        const info: WaitInfo = { machine: name, reason: d.reason, note };
        this.setInfo(waiter, info);
        o.onWait?.(info);
        // One notification per machine and reason, however many jobs wait for it.
        const key = `${name}|${d.reason}`;
        if (!this.notifiedNow.has(key)) {
          this.notifiedNow.add(key);
          this.deps.notify?.(waitNote(name, d.reason));
        }
        const ms = this.deps.retryMs?.(attempt) ?? Math.min(60_000, 15_000 * 2 ** Math.min(attempt, 2));
        attempt += 1;
        await new Promise<void>((resolve) => {
          const done = () => {
            clearTimeout(timer);
            o.signal.removeEventListener('abort', done);
            waiter.wake = () => undefined;
            resolve();
          };
          const timer = setTimeout(done, ms);
          o.signal.addEventListener('abort', done, { once: true });
          waiter.wake = done;
        });
      }
    } finally {
      this.setInfo(waiter, null);
      this.waiters.delete(waiter);
    }
  }

  private setInfo(w: Waiter, info: WaitInfo | null): void {
    w.info = info;
    // A notification is forgotten once no job waits for that machine for that reason (it may be sent again later).
    const live = new Set([...this.waiters].filter((x) => x.info).map((x) => `${x.info!.machine}|${x.info!.reason}`));
    for (const k of [...this.notifiedNow]) if (!live.has(k)) this.notifiedNow.delete(k);
  }

  /** A wrapped "run before each job" refused a job as it started: the machine counts as busy for a while. */
  markBusy(id: string, ms = 15_000): void {
    this.busyUntil.set(id, Date.now() + ms);
  }

  /** A remote placement's job ended. */
  release(p: Placement): void {
    if (p.kind !== 'remote') return;
    const n = (this.active.get(p.machine.id) ?? 1) - 1;
    if (n > 0) this.active.set(p.machine.id, n);
    else this.active.delete(p.machine.id);
    this.nudge();
  }

  /** A stop for a job on a machine, linked to its own signal (removing the machine stops it too). */
  track(id: string, signal: AbortSignal): { signal: AbortSignal; untrack(): void } {
    const ac = new AbortController();
    const stop = () => ac.abort();
    if (signal.aborted) ac.abort();
    signal.addEventListener('abort', stop, { once: true });
    const set = this.running.get(id) ?? new Set();
    set.add(ac);
    this.running.set(id, set);
    return {
      signal: ac.signal,
      untrack: () => {
        signal.removeEventListener('abort', stop);
        set.delete(ac);
        if (!set.size) this.running.delete(id);
      },
    };
  }

  /** The machine was removed: its running jobs stop (and clean up on it). */
  abortMachine(id: string): void {
    for (const ac of this.running.get(id) ?? []) ac.abort();
  }

  /**
   * The machine for Test: waits until no job of Cutroom's runs there, then holds it (no job starts
   * there until `release`). Never waits for the machine to come online: Test says so instead.
   */
  async hold(id: string, signal: AbortSignal): Promise<() => void> {
    while ((this.active.get(id) ?? 0) > 0) {
      if (signal.aborted) throw new Error('Cancelled.');
      await new Promise((r) => setTimeout(r, 500));
    }
    this.active.set(id, (this.active.get(id) ?? 0) + 1);
    const m = this.machine(id);
    return () => (m ? this.release({ kind: 'remote', machine: m }) : this.active.delete(id));
  }

  /** What a job here and there took, per MB of its input (a slow link makes a machine slower than this computer). */
  learn(where: string, type: RouteType, mb: number, seconds: number): void {
    if (!(mb > 0) || !(seconds > 0)) return;
    const key = `${where}:${type}`;
    const v = seconds / mb;
    const old = this.speed.get(key);
    this.speed.set(key, old === undefined ? v : old * 0.6 + v * 0.4);
  }

  /** Expected seconds for `mb` of input at `where` (null: not measured yet). */
  estimate(where: string, type: RouteType, mb: number): number | null {
    const v = this.speed.get(`${where}:${type}`);
    return v === undefined ? null : v * mb;
  }

  /**
   * Run a job where the rules above say: `local` on this computer, or `remote` on a machine. A machine found busy
   * or unreachable as the job starts (before anything ran there) sends it back to choosing (busy: that
   * machine counts as busy for 15 seconds, then is looked at again). With `o.inputBytes`, a machine
   * whose measured time (copies and work) is far longer than this computer's gives way to this computer
   * when it is in the list, never for a pinned job; the default stays "wait", never "fall back".
   */
  async run<T>(type: RouteType, o: RouteOptions & { inputBytes?: number }, local: () => Promise<T>, remote: (m: RenderMachine, signal: AbortSignal) => Promise<T>): Promise<T> {
    const mb = (o.inputBytes ?? 0) / 1024 ** 2;
    const timed = async <R>(where: string, fn: () => Promise<R>): Promise<R> => {
      const t = Date.now();
      const r = await fn();
      this.learn(where, type, mb, (Date.now() - t) / 1000);
      return r;
    };
    for (;;) {
      let p = await this.acquire(type, o);
      if (p.kind === 'remote' && !o.pinned && type !== 'command' && mb > 0 && this.deps.settings().order[type].includes(LOCAL_MACHINE)) {
        const there = this.estimate(p.machine.id, type, mb);
        const here = this.estimate(LOCAL_MACHINE, type, mb);
        if (there !== null && here !== null && there > here * 2 + 20 && (await this.deps.probeLocal(o.signal)) === 'free') {
          this.release(p);
          p = { kind: 'local' };
        }
      }
      o.onPlace?.(p);
      if (p.kind === 'local') return timed(LOCAL_MACHINE, local);
      const t = this.track(p.machine.id, o.signal);
      try {
        return await timed(p.machine.id, () => remote(p.kind === 'remote' ? p.machine : (null as never), t.signal));
      } catch (e) {
        if (o.signal.aborted || t.signal.aborted) throw e;
        if (e instanceof MachineBusyError) this.markBusy(p.machine.id);
        else if (!(e instanceof MachineOfflineError)) throw e;
      } finally {
        t.untrack();
        this.release(p);
      }
    }
  }
}
