import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  JOB_TYPE_LABEL,
  LOCAL_MACHINE,
  MACHINE_JOB_TYPES,
  MAX_MACHINES,
  checkMachineForm,
  cleanMachineSettings,
  cleanOrder,
  cleanPreRun,
  machineAddress,
  preRunWraps,
  preRunFor,
  cleanCaps,
  gpuJobTypes,
  type MachineForm,
  type MachineJobType,
  type MachineSettings,
  type MachineState,
  type MachineTest,
  type MachinesView,
  type RenderMachine,
} from '../../shared/machines';
import { writeFileAtomic } from '../atomicWrite';
import { checkHost, scanHost, trustScannedKey, type HostCheck } from './hostkey';
import { WorkerInstaller, type WorkerBundle } from './install';
import { SETUP_PARTS } from './pins';
import { preRunCheckCommand, workerCommand } from './quote';
import { NODE_DIR } from './pins';
import { RemoteRunner } from './remote';
import { MachineOfflineError, MachineRouter, type ProbeResult } from './router';
import { SSH_FAILED, type Transport } from './transport';

/**
 * Render machines in the app: the list (render-machines.json in Cutroom's data folder, never
 * in a project), the consent question before a machine is added, Test, the order per job type, and
 * the router and runner the jobs use. Electron's parts (the native question, notifications, the page)
 * come in as functions, so the tests run it with stand-ins.
 *
 * Consent: adding a machine ALWAYS asks first with Cutroom's own native question ("Send footage to
 * Dev PC (user@host) for renders?"), also when Claude adds it; the page and Claude can only ask for
 * it. Changing a machine's "run before each job" (a command that runs there) asks again, and so does
 * setting one for this computer.
 */

export interface ConsentQuestion {
  message: string;
  detail: string;
  yes: string;
}

export interface MachineServiceDeps {
  /** Cutroom's data folder for this (render-machines.json, downloads). */
  dir: string;
  transport: Transport;
  bundle(): WorkerBundle;
  /** The native question; true only when the person said yes. */
  ask(q: ConsentQuestion): Promise<boolean>;
  notify(text: string): void;
  onChange?(view: MachinesView): void;
  /** Host-key checks (tests replace them). */
  hosts?: { check(m: RenderMachine): Promise<HostCheck>; scan: typeof scanHost; trust: typeof trustScannedKey };
  /** Test a new machine right after it is added (default true; tests turn it off). */
  autoTest?: boolean;
  /** Run this computer's "run before each job" check (tests replace it). */
  runLocal?(cmd: string, signal: AbortSignal): Promise<number>;
}

export class MachineError extends Error {}

function runLocalCheck(cmd: string, signal: AbortSignal): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn('/bin/sh', ['-c', cmd], { stdio: 'ignore' });
    const kill = () => child.kill('SIGKILL');
    const timer = setTimeout(kill, 60_000);
    signal.addEventListener('abort', kill, { once: true });
    child.on('error', () => resolve(127));
    child.on('close', (code) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', kill);
      resolve(code ?? 1);
    });
  });
}

export class MachineService {
  private settings: MachineSettings = cleanMachineSettings(null);
  private readonly states = new Map<string, MachineState>();
  private test: MachineTest | null = null;
  private offer: MachinesView['offer'] = null;
  readonly router: MachineRouter;
  readonly installer: WorkerInstaller;
  readonly runner: RemoteRunner;
  /** Animations pinned to a machine by their clip's menu ("Render on Dev PC"), by placeholder id. */
  readonly pins = new Map<string, string>();
  private readonly file: string;

  constructor(private readonly deps: MachineServiceDeps) {
    this.file = join(deps.dir, 'render-machines.json');
    this.installer = new WorkerInstaller(deps.transport, deps.bundle);
    this.runner = new RemoteRunner(deps.transport, this.installer, () => deps.bundle().version);
    this.router = new MachineRouter({
      settings: () => this.settings,
      probeRemote: (m, signal, type) => this.probeRemote(m, signal, type),
      probeLocal: (signal) => this.probeLocal(signal),
      notify: (text) => deps.notify(text),
    });
  }

  async load(): Promise<void> {
    try {
      this.settings = cleanMachineSettings(JSON.parse(await readFile(this.file, 'utf8')));
    } catch {
      this.settings = cleanMachineSettings(null);
    }
  }

  get(): MachineSettings {
    return this.settings;
  }

  machine(idOrName: string): RenderMachine | null {
    const key = idOrName.trim().toLowerCase();
    return this.settings.machines.find((m) => m.id === idOrName || m.name.toLowerCase() === key) ?? null;
  }

  view(): MachinesView {
    return {
      settings: structuredClone(this.settings),
      machines: this.settings.machines.map((m) => ({ ...m, state: this.states.get(m.id) ?? 'unknown', address: machineAddress(m) })),
      waiting: this.router.waiting().map((w) => ({ type: w.type, note: w.info.note })),
      test: this.test ? { ...this.test } : null,
      offer: this.offer ? { ...this.offer, types: [...this.offer.types] } : null,
    };
  }

  private async save(): Promise<void> {
    await writeFileAtomic(this.file, JSON.stringify(this.settings, null, 2));
    this.changed();
  }

  changed(): void {
    this.deps.onChange?.(this.view());
    this.router.nudge();
  }

  // ------------------------------------------------------------ probes

  private async probeRemote(m: RenderMachine, signal: AbortSignal, type: MachineJobType | 'command' = 'command'): Promise<ProbeResult> {
    // A check runs as it is; a wrapper (a lock command ending with "--") is asked to run "true": it refuses when the machine is busy.
    // Animations need Chrome's sandbox there, or the person's yes to run them without it.
    if (type === 'animation' && m.caps && !m.caps.sandbox.ok && m.animationsWithoutSandbox !== true) return 'offline';
    const pre = preRunFor(m, type);
    const check = !pre ? 'true' : preRunWraps(pre) ? `${pre} true` : preRunCheckCommand(pre);
    const r = await this.deps.transport.exec(m, check, { signal, timeoutMs: 90_000, connectTimeoutSec: 6 });
    // 126 and 127: the check could not run at all (not found, not allowed). That is not "busy": the job
    // starts, and fails with a plain message (remote.ts) instead of waiting for ever.
    const state: ProbeResult = r.code === 0 || r.code === 126 || r.code === 127 ? 'free' : r.code === SSH_FAILED ? 'offline' : 'busy';
    this.setState(m.id, state === 'free' ? 'online' : state);
    return state;
  }

  private async probeLocal(signal: AbortSignal): Promise<ProbeResult> {
    const cmd = this.settings.localPreRun;
    if (!cmd) return 'free';
    return (await (this.deps.runLocal ?? runLocalCheck)(cmd, signal)) === 0 ? 'free' : 'busy';
  }

  private setState(id: string, s: MachineState): void {
    if (this.states.get(id) === s) return;
    this.states.set(id, s);
    this.deps.onChange?.(this.view());
  }

  /** Look at every machine now (Settings opened). */
  async refresh(): Promise<MachinesView> {
    const signal = new AbortController().signal;
    await Promise.all(this.settings.machines.map((m) => this.probeRemote(m, signal).catch(() => 'offline')));
    return this.view();
  }

  // ------------------------------------------------------------ the list

  /**
   * Add a machine: checks the form, connects (host key: known, or read and shown in the question),
   * asks the person, and only on yes saves it. `by` is who asked ("You", or an agent's name).
   */
  async add(form: MachineForm | unknown, by: string): Promise<RenderMachine> {
    const f = checkMachineForm(form);
    if (!f.ok) throw new MachineError(f.error);
    if (this.settings.machines.length >= MAX_MACHINES) throw new MachineError(`Cutroom keeps at most ${MAX_MACHINES} render machines.`);
    const v = f.value;
    if (this.settings.machines.some((m) => m.name.toLowerCase() === v.name.toLowerCase())) throw new MachineError(`There is already a render machine called "${v.name}".`);
    const probe: RenderMachine = { id: 'm0000000000', ...v, approvedAt: 1, addedBy: by };
    const hosts = this.deps.hosts ?? { check: (m: RenderMachine) => checkHost(m), scan: scanHost, trust: trustScannedKey };
    const host = await hosts.check(probe);
    if (host.state === 'changed') throw new MachineError(`${v.name}'s host key is not the one this computer knows (it changed). Cutroom does not connect to it. If the machine was set up again, fix it in ~/.ssh/known_hosts first.`);
    if (host.state === 'noKnownHosts') throw new MachineError(`Your SSH settings for ${v.name} don't keep host keys (UserKnownHostsFile is /dev/null), so Cutroom can't check it is really that machine. Remove that line for this host in ~/.ssh/config, then add it again.`);
    if (host.state === 'denied') throw new MachineError(`${v.name} refused the SSH login. Check that "ssh ${machineAddress(v)}" works from Terminal with your key (Cutroom never asks for passwords).`);
    if (host.state === 'offline') throw new MachineError(`${v.name} could not be reached over SSH${host.why ? ` (${host.why})` : ''}. Check the host and that the machine is on.`);
    const scanned = host.state === 'unknown' ? await hosts.scan(probe) : null;
    if (host.state === 'unknown' && !scanned) throw new MachineError(`Cutroom could not read ${v.name}'s host key, so it did not connect.`);
    const lines = [
      'Cutroom will upload the parts of your footage each job needs to this machine over SSH, run the job there with the Cutroom worker (installed in ~/.cutroom-worker, no sudo), download the result and delete the uploads.',
      by !== 'You' ? `${by} asked to add it.` : '',
      v.preRun ? `Before each job it runs: ${v.preRun}` : '',
      scanned ? `This computer has never connected to it before. Its SSH host key fingerprint is ${scanned.fingerprints.join(', ')}. Say yes only if it matches the machine's own (ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub on it).` : '',
    ].filter(Boolean);
    const yes = await this.deps.ask({ message: `Send footage to ${v.name} (${machineAddress(v)}) for renders?`, detail: lines.join('\n\n'), yes: 'Send footage there' });
    if (!yes) throw new MachineError(`${v.name} was not added (the person said no).`);
    if (scanned && !(await hosts.trust(probe, scanned))) throw new MachineError(`Cutroom could not connect to ${v.name} with the key you saw, so it was not added.`);
    const m: RenderMachine = { ...probe, id: `m${randomBytes(8).toString('hex').slice(0, 10)}`, approvedAt: Date.now() };
    this.settings = cleanMachineSettings({ ...this.settings, machines: [...this.settings.machines, m] });
    this.states.set(m.id, 'online');
    await this.save();
    // Test at once (it installs the worker and finds the GPU; a GPU machine then gets the "put it first" offer).
    if (this.deps.autoTest !== false) void this.runTest(m.id).catch(() => undefined);
    return this.machine(m.id)!;
  }

  async remove(id: string): Promise<void> {
    // Its running jobs stop first (and clean up on it).
    this.router.abortMachine(id);
    const machines = this.settings.machines.filter((m) => m.id !== id);
    this.settings = cleanMachineSettings({ ...this.settings, machines });
    for (const [k, v] of [...this.pins]) if (v === id) this.pins.delete(k);
    this.states.delete(id);
    await this.save();
  }

  async setOrder(type: MachineJobType, ids: unknown): Promise<void> {
    if (!MACHINE_JOB_TYPES.includes(type)) throw new MachineError('Unknown job type.');
    const known = new Set(this.settings.machines.map((m) => m.id));
    this.settings = { ...this.settings, order: { ...this.settings.order, [type]: cleanOrder(ids, known) } };
    await this.save();
  }

  /** One job type's own "run before each job" on a machine ('' goes back to the machine's): asked natively first. */
  async setPreRunFor(id: string, type: MachineJobType, cmd: unknown): Promise<void> {
    const m = this.machine(id);
    const c = cleanPreRun(cmd);
    if (!m || !MACHINE_JOB_TYPES.includes(type)) throw new MachineError('That render machine is not in Settings any more.');
    if (c === null) throw new MachineError('"Run before each job" must be one line of at most 500 characters.');
    if (c && c !== m.preRunByType?.[type] && !(await this.deps.ask({ message: `Run this on ${m.name} before each ${JOB_TYPE_LABEL[type].toLowerCase()} job?`, detail: c, yes: 'Run it' }))) return;
    const byType = { ...(m.preRunByType ?? {}), [type]: c };
    this.settings = cleanMachineSettings({ ...this.settings, machines: this.settings.machines.map((x) => (x.id === id ? { ...x, preRunByType: byType } : x)) });
    await this.save();
  }

  /** The offer after Test: that machine first in each of these job types' lists. */
  async acceptOffer(id: string): Promise<void> {
    const o = this.offer;
    if (!o || o.id !== id) return;
    this.offer = null;
    const order = { ...this.settings.order };
    for (const t of o.types) order[t] = [id, ...order[t].filter((x) => x !== id)];
    this.settings = cleanMachineSettings({ ...this.settings, order });
    await this.save();
  }

  dismissOffer(): void {
    this.offer = null;
    this.changed();
  }

  async setSkipBusy(on: boolean): Promise<void> {
    this.settings = { ...this.settings, skipBusy: on === true };
    await this.save();
  }

  /** A machine's "run before each job" (a command that runs there): asked natively first. */
  async setPreRun(id: string, cmd: unknown): Promise<void> {
    const m = this.machine(id);
    const c = cleanPreRun(cmd);
    if (!m) throw new MachineError('That render machine is not in Settings any more.');
    if (c === null) throw new MachineError('"Run before each job" must be one line of at most 500 characters.');
    if (c && c !== m.preRun && !(await this.deps.ask({ message: `Run this on ${m.name} before each job?`, detail: c, yes: 'Run it' }))) return;
    this.settings = cleanMachineSettings({ ...this.settings, machines: this.settings.machines.map((x) => (x.id === id ? { ...x, preRun: c } : x)) });
    await this.save();
  }

  /** This computer's "run before each job" (a check: non-zero = busy): asked natively first. */
  async setLocalPreRun(cmd: unknown): Promise<void> {
    const c = cleanPreRun(cmd);
    if (c === null || (c && preRunWraps(c))) throw new MachineError('On this computer, "Run before each job" is a check: one line that exits 0 when the computer is free (it can\'t wrap the job).');
    if (c && c !== this.settings.localPreRun && !(await this.deps.ask({ message: 'Run this on this computer before each job?', detail: `${c}\n\nIf it exits with anything but 0, the job waits and tries again.`, yes: 'Run it' }))) return;
    this.settings = { ...this.settings, localPreRun: c };
    await this.save();
  }

  /** Test: connect, report the GPU and free space, install or update the worker and every tool. */
  async runTest(id: string, signal: AbortSignal = new AbortController().signal): Promise<MachineTest> {
    const m = this.machine(id);
    if (!m) throw new MachineError('That render machine is not in Settings any more.');
    const set = (t: Partial<MachineTest>) => {
      this.test = { id, note: '', done: false, ...this.test, ...t };
      this.deps.onChange?.(this.view());
    };
    this.test = { id, note: 'Connecting', done: false };
    set({});
    // Test waits for Cutroom's jobs on that machine to end, and holds it meanwhile (never installs beside a job).
    let release: (() => void) | null = null;
    try {
      set({ note: 'Waiting for its jobs to end' });
      release = await this.router.hold(id, signal);
      set({ note: 'Connecting' });
      this.installer.forget(m);
      const info = await this.installer.info(m, signal);
      this.setState(id, 'online');
      this.settings = cleanMachineSettings({ ...this.settings, machines: this.settings.machines.map((x) => (x.id === id ? { ...x, ...(info.gpu ? { gpu: info.gpu } : {}), system: info.system, ...(info.freeBytes !== null ? { freeBytes: info.freeBytes } : {}) } : x)) });
      await this.save();
      if (!info.key) throw new MachineError(`Cutroom has no worker for ${info.system || 'this kind of computer'} yet.`);
      await this.installer.ensure(this.machine(id)!, info.key === 'linux-arm64' ? SETUP_PARTS.filter((p) => p !== 'animation') : [...SETUP_PARTS], { signal, note: (note) => set({ note }) });
      // Job folders a crash or a lost connection left there (no live worker) are deleted now.
      await this.deps.transport.exec(m, workerCommand(this.deps.bundle().version, NODE_DIR, ['sweep']), { signal, timeoutMs: 120_000 });
      // What each job can use there (the GPU paths that really work), kept with the machine.
      const caps = cleanCaps(await this.installer.probe(this.machine(id)!, { signal, note: (note) => set({ note }) }));
      this.settings = cleanMachineSettings({ ...this.settings, machines: this.settings.machines.map((x) => (x.id === id ? { ...x, ...(caps ? { caps } : {}) } : x)) });
      await this.save();
      let now = this.machine(id)!;
      // Animations without Chrome's sandbox: asked once per machine, natively.
      if (now.caps && !now.caps.sandbox.ok && now.animationsWithoutSandbox === undefined) {
        const yes = await this.deps.ask({
          message: `Run animations on ${now.name} without Chrome's sandbox?`,
          detail: `Chrome's sandbox can't start on ${now.name}${now.caps.sandbox.apparmor ? ' (Ubuntu blocks it until it is allowed once; Settings > Render machines shows the commands)' : ''}. An animation is code Claude writes. Without the sandbox, only the page's own limits keep that code in: it can reach nothing but its own job, but a flaw in Chrome could let it reach the rest of ${now.name}.\n\nSay no to keep animations off ${now.name} (they render on your other machines or here).`,
          yes: 'Run them there',
        });
        this.settings = cleanMachineSettings({ ...this.settings, machines: this.settings.machines.map((x) => (x.id === id ? { ...x, animationsWithoutSandbox: yes } : x)) });
        await this.save();
        now = this.machine(id)!;
      }
      const types = gpuJobTypes(now.caps).filter((t) => this.settings.order[t][0] !== id && (t !== 'animation' || now.caps?.sandbox.ok || now.animationsWithoutSandbox === true));
      this.offer = types.length ? { id, name: now.name, types } : null;
      set({ note: 'Ready', done: true });
    } catch (e) {
      if (e instanceof MachineOfflineError) this.setState(id, 'offline');
      set({ note: '', done: true, error: e instanceof Error ? e.message : String(e) });
    } finally {
      release?.();
    }
    return { ...this.test! };
  }

  /** Claude's list: names, address, GPU, state, which job types use each, and what waits. */
  async listForAgent(): Promise<{ machines: Record<string, unknown>[]; thisComputer: Record<string, unknown>; waiting: { type: string; note: string }[] }> {
    await this.refresh();
    const uses = (id: string) => MACHINE_JOB_TYPES.filter((t) => this.settings.order[t].includes(id)).map((t) => `${JOB_TYPE_LABEL[t]} (#${this.settings.order[t].indexOf(id) + 1})`);
    return {
      machines: this.settings.machines.map((m) => ({ name: m.name, address: machineAddress(m), gpu: m.gpu ?? null, system: m.system ?? null, state: this.states.get(m.id) ?? 'unknown', usedFor: uses(m.id), addedBy: m.addedBy })),
      thisComputer: { usedFor: uses(LOCAL_MACHINE) },
      waiting: this.router.waiting().map((w) => ({ type: JOB_TYPE_LABEL[w.type], note: w.info.note })),
    };
  }
}
