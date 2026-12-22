/**
 * Render machines: other computers that run Cutroom's heavy jobs over SSH (a GPU box at
 * home, a rented cloud GPU). Shared by the main process (which owns the list, asks before a machine is
 * added and runs the jobs) and the page (Settings > Render machines).
 *
 * Nothing here is ever a password or a key: a machine is a name and an SSH address; Cutroom connects
 * with the person's own ssh, their ~/.ssh/config and their key agent.
 */

/** The jobs that can run on another machine (preview copies always stay on this computer). */
export type MachineJobType = 'animation' | 'cutout' | 'export' | 'captions';
export const MACHINE_JOB_TYPES: readonly MachineJobType[] = ['animation', 'cutout', 'export', 'captions'];

/** "This computer" in a job type's list. */
export const LOCAL_MACHINE = 'local';

export interface RenderMachine {
  /** Cutroom's own id ("m" and 10 letters or digits); never shown, never in a command. */
  id: string;
  /** What the person calls it ("Dev PC"). Shown only; never part of a command. */
  name: string;
  /** The SSH host: a name from ~/.ssh/config, a host name or an IP address. */
  host: string;
  /** The SSH user ('' = the one ssh picks from the config). */
  user: string;
  /** The SSH port (22 by default; the config's when it says otherwise and this is 22). */
  port: number;
  /**
   * "Run before each job" (optional): a shell command run on the machine before each job. A non-zero
   * exit means the machine is busy (the job waits and tries again; never a failure). A command that
   * ends with "--" wraps the job instead (a lock: flock -n /tmp/gpu.lock --), so its lock is held
   * for the whole job; it is busy when it exits before the job started.
   */
  preRun: string;
  /**
   * "Run before each job" for one job type instead of the one above (optional; none by default):
   * e.g. a shared GPU lock for exports and captions, an exclusive one for Remove background.
   */
  preRunByType?: Partial<Record<MachineJobType, string>>;
  /** What Test found: the graphics chip ("NVIDIA RTX A5000"), the system, free space. */
  gpu?: string;
  /** What Test found each job can use there (the GPU paths that really worked). */
  caps?: MachineCaps;
  /** The person's answer to "run animations there without Chrome's sandbox?" (asked once, natively). */
  animationsWithoutSandbox?: boolean;
  system?: string;
  freeBytes?: number;
  /** When the person said yes to sending footage there (ms). */
  approvedAt: number;
  /** Who added it: "You" or the agent's name (Claude). */
  addedBy: string;
}

export interface MachineSettings {
  machines: RenderMachine[];
  /** Per job type, the machines in order (ids, LOCAL_MACHINE for this computer). */
  order: Record<MachineJobType, string[]>;
  /** Also skip machines that are busy, not only offline (off by default: busy machines are waited for). */
  skipBusy: boolean;
  /** "Run before each job" on this computer (a check only: non-zero = busy). */
  localPreRun: string;
}

export const DEFAULT_MACHINE_SETTINGS: MachineSettings = {
  machines: [],
  order: { animation: [LOCAL_MACHINE], cutout: [LOCAL_MACHINE], export: [LOCAL_MACHINE], captions: [LOCAL_MACHINE] },
  skipBusy: false,
  localPreRun: '',
};

export const MAX_MACHINES = 20;

/** What the page and agents see of a machine's state right now. */
export type MachineState = 'online' | 'offline' | 'busy' | 'unknown';

export interface MachineView extends RenderMachine {
  state: MachineState;
  /** "ssh user@host" as the person would type it (shown in Settings). */
  address: string;
}

/** The form's fields (Add machine; Claude's add_render_machine). */
export interface MachineForm {
  name: string;
  host: string;
  user?: string;
  port?: number;
  preRun?: string;
}

// A host: a config alias, a DNS name or an IPv4 address; never starting with "-" (an ssh option).
const HOST_RE = /^[A-Za-z0-9_](?:[A-Za-z0-9._-]{0,252})$/;
// An IPv6 address, bare (ssh takes it without brackets).
const HOST6_RE = /^[0-9A-Fa-f:]{2,45}$/;
const USER_RE = /^[A-Za-z_][A-Za-z0-9_.-]{0,31}$/;
const ID_RE = /^m[a-z0-9]{10}$/;

export function isMachineId(v: unknown): v is string {
  return typeof v === 'string' && ID_RE.test(v);
}

/** A machine's display name: 1 to 40 characters, no control characters. */
export function cleanMachineName(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  // eslint-disable-next-line no-control-regex
  const n = v.replace(/[\u0000-\u001f\u007f​-‏‪-‮⁦-⁩]/g, ' ').replace(/\s+/g, ' ').trim();
  return n && n.length <= 40 ? n : null;
}

export function isSafeHost(v: unknown): v is string {
  return typeof v === 'string' && v.length <= 253 && (HOST_RE.test(v) || (v.includes(':') && HOST6_RE.test(v)));
}

export function isSafeUser(v: unknown): v is string {
  return typeof v === 'string' && (v === '' || USER_RE.test(v));
}

/** "Run before each job": at most 500 characters on one line (it is a shell command the person wrote). */
export function cleanPreRun(v: unknown): string | null {
  if (v === undefined || v === null) return '';
  if (typeof v !== 'string') return null;
  const t = v.trim();
  // eslint-disable-next-line no-control-regex
  // (No backslash: every shell reads the command the same way then, fish too: quote.ts shq.)
  if (t.length > 500 || /[\u0000-\u001f\u007f\\]/.test(t)) return null;
  return t;
}

/** Does a "run before each job" command wrap the job (ends with "--") rather than check before it? */
export function preRunWraps(cmd: string): boolean {
  return /(^|\s)--$/.test(cmd.trim());
}

/** The form checked: a clean machine (without id and approval), or the first problem in plain words. */
export function checkMachineForm(f: unknown): { ok: true; value: Required<MachineForm> } | { ok: false; error: string } {
  if (!f || typeof f !== 'object') return { ok: false, error: 'Fill in the name and the SSH host.' };
  const o = f as Record<string, unknown>;
  const name = cleanMachineName(o.name);
  if (!name) return { ok: false, error: 'Give the machine a name (up to 40 characters).' };
  const host = typeof o.host === 'string' ? o.host.trim() : '';
  if (!isSafeHost(host)) return { ok: false, error: 'The SSH host must be a host name, an address or a name from your SSH config (letters, digits, dots and dashes).' };
  const user = typeof o.user === 'string' ? o.user.trim() : '';
  if (!isSafeUser(user)) return { ok: false, error: 'The SSH user must be a plain user name (letters, digits, dots, dashes), or empty.' };
  const port = o.port === undefined || o.port === null || o.port === '' ? 22 : Number(o.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return { ok: false, error: 'The SSH port must be a number from 1 to 65535.' };
  const preRun = cleanPreRun(o.preRun);
  if (preRun === null) return { ok: false, error: '"Run before each job" must be one line of at most 500 characters.' };
  return { ok: true, value: { name, host, user, port, preRun } };
}

/** "user@host" (and the port when it is not 22), as the person knows the address. */
export function machineAddress(m: Pick<RenderMachine, 'host' | 'user' | 'port'>): string {
  return `${m.user ? `${m.user}@` : ''}${m.host}${m.port !== 22 ? ` -p ${m.port}` : ''}`;
}

function cleanMachine(raw: unknown): RenderMachine | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  if (!isMachineId(o.id)) return null;
  const f = checkMachineForm(o);
  if (!f.ok) return null;
  const approvedAt = typeof o.approvedAt === 'number' && Number.isFinite(o.approvedAt) ? o.approvedAt : 0;
  // A machine nobody said yes to is never kept.
  if (!(approvedAt > 0)) return null;
  const text = (v: unknown, max: number) => (typeof v === 'string' && v.length <= max ? cleanMachineName(v.slice(0, 40)) ?? undefined : undefined);
  return {
    id: o.id,
    ...f.value,
    ...(text(o.gpu, 120) ? { gpu: text(o.gpu, 120) } : {}),
    ...(text(o.system, 120) ? { system: text(o.system, 120) } : {}),
    ...(typeof o.freeBytes === 'number' && o.freeBytes >= 0 && Number.isFinite(o.freeBytes) ? { freeBytes: o.freeBytes } : {}),
    ...(cleanByType(o.preRunByType) ? { preRunByType: cleanByType(o.preRunByType) } : {}),
    ...(cleanCaps(o.caps) ? { caps: cleanCaps(o.caps) } : {}),
    ...(typeof o.animationsWithoutSandbox === 'boolean' ? { animationsWithoutSandbox: o.animationsWithoutSandbox } : {}),
    approvedAt,
    addedBy: cleanMachineName(o.addedBy) ?? 'You',
  };
}

function cleanByType(raw: unknown): Partial<Record<MachineJobType, string>> | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const out: Partial<Record<MachineJobType, string>> = {};
  for (const t of MACHINE_JOB_TYPES) {
    const v = cleanPreRun((raw as Record<string, unknown>)[t]);
    if (v) out[t] = v;
  }
  return Object.keys(out).length ? out : undefined;
}

/** One job type's list: known machines only, each once, never empty (this computer when nothing is left). */
export function cleanOrder(raw: unknown, known: ReadonlySet<string>): string[] {
  const out: string[] = [];
  if (Array.isArray(raw)) for (const v of raw.slice(0, MAX_MACHINES + 1)) if (typeof v === 'string' && (v === LOCAL_MACHINE || known.has(v)) && !out.includes(v)) out.push(v);
  return out.length ? out : [LOCAL_MACHINE];
}

/** Settings read from disk: anything unknown or damaged falls back to the default. */
export function cleanMachineSettings(raw: unknown): MachineSettings {
  if (!raw || typeof raw !== 'object') return structuredClone(DEFAULT_MACHINE_SETTINGS);
  const o = raw as Record<string, unknown>;
  const machines: RenderMachine[] = [];
  if (Array.isArray(o.machines)) {
    for (const m of o.machines.slice(0, MAX_MACHINES)) {
      const c = cleanMachine(m);
      if (c && !machines.some((x) => x.id === c.id)) machines.push(c);
    }
  }
  const known = new Set(machines.map((m) => m.id));
  const orderRaw = (o.order && typeof o.order === 'object' ? o.order : {}) as Record<string, unknown>;
  const order = Object.fromEntries(MACHINE_JOB_TYPES.map((t) => [t, cleanOrder(orderRaw[t], known)])) as Record<MachineJobType, string[]>;
  const localPreRun = cleanPreRun(o.localPreRun);
  return { machines, order, skipBusy: o.skipBusy === true, localPreRun: localPreRun && !preRunWraps(localPreRun) ? localPreRun : '' };
}

/** Job types in plain words (Settings, Tasks, Claude's list). */
export const JOB_TYPE_LABEL: Record<MachineJobType | 'command', string> = {
  command: "Claude's commands",
  animation: 'Animations',
  cutout: 'Remove background',
  export: 'Export',
  captions: 'Auto captions',
};

/** What a Test is doing now (Settings shows it under the machine). */
export interface MachineTest {
  id: string;
  /** "Connecting", "Downloading Chrome for animations", "Ready". */
  note: string;
  done: boolean;
  error?: string;
}

/** Everything Settings > Render machines shows. */
export interface MachinesView {
  settings: MachineSettings;
  machines: MachineView[];
  /** Jobs waiting for a machine now ("Dev PC is offline, waiting"). */
  waiting: { type: MachineJobType | 'command'; note: string }[];
  test: MachineTest | null;
  /** After Test found a GPU: put that machine first for these job types (one click in Settings). */
  offer: { id: string; name: string; types: MachineJobType[] } | null;
}

/** What Test found a machine can do (stored with the machine; the worker keeps the same in tools/caps.json). */
export interface MachineCaps {
  gpu: { vendor: 'nvidia' | 'apple' | 'amd' | 'intel' | null; name: string | null; driver: string | null; computeCap: string | null; memoryMb: number | null };
  /** Remove background's model: onnxruntime's CUDA or CoreML provider, or the CPU. */
  removeBg: 'cuda' | 'coreml' | 'cpu';
  /** Auto captions: whisper.cpp built with CUDA, Metal, or the CPU build. */
  captions: 'cuda' | 'metal' | 'cpu';
  /** Export encoding: NVENC (with which ffmpeg build), VideoToolbox, or x264 on the CPU. */
  export: 'nvenc' | 'nvenc-8.1' | 'videotoolbox' | 'cpu';
  /** Animations: Chrome's WebGL on the GPU (and its renderer string), or SwiftShader on the CPU. */
  animation: { gl: 'gpu' | 'swiftshader'; flags: string; renderer: string };
  /** Chrome's sandbox: works, or off (apparmor: because of Ubuntu's user-namespace rule, which a one-time fix lifts). */
  sandbox: { ok: boolean; apparmor?: boolean };
  /** Why something fell back to the CPU (one line each). */
  notes: string[];
}

/** A machine's "run before each job" for a job type (its own override, else the machine's). */
export function preRunFor(m: Pick<RenderMachine, 'preRun' | 'preRunByType'>, type: MachineJobType | 'command'): string {
  return (type !== 'command' ? m.preRunByType?.[type] : undefined) || m.preRun;
}

const capText = (v: unknown, max = 120): string | null => (typeof v === 'string' ? cleanMachineName(v.slice(0, 40).padEnd(1)) && v.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, ' ').trim().slice(0, max) : null) || null;

/** Capabilities from a machine (Test's probe, or the file): only known values and short plain texts. */
export function cleanCaps(raw: unknown): MachineCaps | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const o = raw as Record<string, unknown>;
  const g = (o.gpu ?? {}) as Record<string, unknown>;
  const pick = <T extends string>(v: unknown, ok: readonly T[], d: T): T => (ok.includes(v as T) ? (v as T) : d);
  const a = (o.animation ?? {}) as Record<string, unknown>;
  const sb = (o.sandbox ?? {}) as Record<string, unknown>;
  const flags = typeof a.flags === 'string' && /^[A-Za-z0-9=,\- ]{0,300}$/.test(a.flags) ? a.flags : '';
  return {
    gpu: { vendor: pick(g.vendor, ['nvidia', 'apple', 'amd', 'intel'] as const, null as never) ?? null, name: capText(g.name), driver: capText(g.driver, 40), computeCap: capText(g.computeCap, 10), memoryMb: typeof g.memoryMb === 'number' && Number.isFinite(g.memoryMb) ? g.memoryMb : null },
    removeBg: pick(o.removeBg, ['cuda', 'coreml', 'cpu'] as const, 'cpu'),
    captions: pick(o.captions, ['cuda', 'metal', 'cpu'] as const, 'cpu'),
    export: pick(o.export, ['nvenc', 'nvenc-8.1', 'videotoolbox', 'cpu'] as const, 'cpu'),
    animation: { gl: pick(a.gl, ['gpu', 'swiftshader'] as const, 'swiftshader'), flags, renderer: capText(a.renderer) ?? '' },
    sandbox: { ok: sb.ok !== false, ...(sb.apparmor === true ? { apparmor: true } : {}) },
    notes: Array.isArray(o.notes) ? o.notes.slice(0, 10).map((n) => capText(n, 300)).filter((n): n is string => Boolean(n)) : [],
  };
}

/** The job types a machine's GPU makes faster (Test's caps), for the "put it first" offer. */
export function gpuJobTypes(caps: MachineCaps | undefined): MachineJobType[] {
  if (!caps) return [];
  const out: MachineJobType[] = [];
  if (caps.removeBg !== 'cpu') out.push('cutout');
  if (caps.animation.gl === 'gpu' && caps.sandbox.ok) out.push('animation');
  if (caps.export !== 'cpu') out.push('export');
  if (caps.captions !== 'cpu') out.push('captions');
  return out;
}

/** The Chrome build the worker uses (src/main/machines/pins.ts pins its download). */
export const CHROME_VERSION = '159.0.8154.112';

/**
 * The one-time commands that let animations use Chrome's sandbox on a machine where Ubuntu's AppArmor
 * rule blocks it. Built here from Cutroom's own pin (never from text a machine sent): they copy the
 * worker's Chrome to /opt/cutroom (owned by the system, so nothing the SSH user runs can change it) and
 * allow that copy, and only that copy, to use the sandbox. The person runs them; Cutroom never runs sudo.
 */
export function sandboxFixText(version = CHROME_VERSION): string {
  const dir = `/opt/cutroom/chrome-${version}`;
  return [
    'sudo mkdir -p /opt/cutroom',
    `sudo cp -R ~/.cutroom-worker/tools/chrome-${version}/chrome-headless-shell-linux64 ${dir}`,
    `sudo chown -R root:root ${dir}`,
    `sudo chmod -R go-w ${dir}`,
    "sudo tee /etc/apparmor.d/cutroom-chrome >/dev/null <<'EOF'",
    'abi <abi/4.0>,',
    'include <tunables/global>',
    `profile cutroom-chrome ${dir}/chrome-headless-shell flags=(unconfined) {`,
    '  userns,',
    '}',
    'EOF',
    'sudo apparmor_parser -r /etc/apparmor.d/cutroom-chrome',
  ].join('\n');
}
