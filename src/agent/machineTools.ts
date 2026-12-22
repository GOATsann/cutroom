import { z } from 'zod';
import type { ToolDef, ToolResult } from './tools';

/**
 * Render machines for Claude in the chat. Claude may send work to machines the person
 * already approved, at its own discretion (Tasks says "started by Claude"); adding a machine always
 * goes through Cutroom's own native question first. With "Project and Cutroom tools", only Cutroom's
 * own job types (an animation clip's render, a clip's Remove background) can be sent; a command of
 * Claude's own on a machine needs "All files and tools". Jobs Claude starts follow the same waiting
 * rules as the person's, and Claude sees the waiting state.
 */

export interface MachineRunRequest {
  machine: string;
  clip?: string;
  command?: string;
  files?: string[];
  outputs?: string[];
  job?: string;
  waitSeconds?: number;
}

export interface MachinesAccess {
  list(): Promise<unknown>;
  add(form: { name: string; host: string; user?: string; port?: number; preRun?: string }, by: string): Promise<unknown>;
  run(req: MachineRunRequest, by: string, access: 'web' | 'full', signal?: AbortSignal): Promise<unknown>;
}

const text = (t: string, isError = false): ToolResult => ({ content: [{ type: 'text', text: t }], ...(isError ? { isError: true } : {}) });
const fail = (e: unknown) => text(JSON.stringify({ ok: false, error: e instanceof Error ? e.message : String(e) }), true);
const none = () => text(JSON.stringify({ ok: false, error: 'Render machines are not available in this copy of Cutroom.' }), true);

export const MACHINE_TOOLS: ToolDef[] = [
  {
    name: 'list_render_machines',
    title: 'List render machines',
    description:
      "The person's render machines (other computers that run Cutroom's heavy jobs over SSH): name, address, graphics chip, state (online, offline, busy), and which job types use each, in order. Also what is waiting for a machine now (\"Dev PC is offline, waiting\"). Animations, Remove background, Export and Auto captions go to the first online machine of their list by themselves; you do not need to do anything for that.",
    shape: {},
    readOnly: true,
    async run(_args, env) {
      if (!env.machines) return none();
      try {
        return text(JSON.stringify({ ok: true, ...(await env.machines.list()) as object }));
      } catch (e) {
        return fail(e);
      }
    },
  },
  {
    name: 'add_render_machine',
    title: 'Add a render machine',
    description:
      'Add a computer the person can SSH into (their dev PC, a GPU box, a rented cloud GPU) as a render machine. Cutroom ALWAYS asks the person first in its own window ("Send footage to Dev PC (user@host) for renders?"); the result says whether they said yes. Check first that ssh works and what GPU it has (with All files and tools you can run ssh yourself). `host` is a host name, an address or a name from their ~/.ssh/config; `preRun` is an optional command run there before each job (non-zero exit = busy, the job waits; ending with "--" wraps the job, e.g. a lock: "flock -n /tmp/gpu.lock --"). Passwords and keys are never asked for or stored. After adding, the person orders the machines per job type in Settings > Render machines.',
    shape: {
      name: z.string().min(1).max(40).describe('What to call it ("Dev PC").'),
      host: z.string().min(1).max(253).describe('The SSH host.'),
      user: z.string().max(32).optional().describe('The SSH user (empty: the one ssh picks).'),
      port: z.number().int().min(1).max(65535).optional().describe('The SSH port (22).'),
      preRun: z.string().max(500).optional().describe('Run before each job (optional).'),
    },
    readOnly: false,
    async run(args, env) {
      if (!env.machines) return none();
      try {
        return text(JSON.stringify({ ok: true, ...(await env.machines.add(args as { name: string; host: string }, env.author().name)) as object }));
      } catch (e) {
        return fail(e);
      }
    },
  },
  {
    name: 'run_on_render_machine',
    title: 'Run on a render machine',
    description:
      "Send work to one of the person's render machines (list_render_machines names them). `clip`: an animation clip renders there (or a clip with Remove background has its cut-out made there): it is pinned to that machine and waits for it if it is offline or busy. `command` (only with All files and tools): a shell command of your own that runs in a fresh job folder on the machine, with `files` (project files, relative to the project folder) copied into its in/ folder; files it writes into out/ named in `outputs` come back into the project's media/ folder. The call waits up to `waitSeconds` (default 60); a job still running or waiting returns its `job` id: call again with { job } to keep waiting. Everything shows in Tasks as started by you; the person can cancel it there.",
    shape: {
      machine: z.string().max(40).optional().describe('The machine\'s name, as list_render_machines gives it.'),
      clip: z.string().max(128).optional().describe('An animation clip id, or a clip with Remove background on.'),
      command: z.string().max(4000).optional().describe('A shell command to run there (All files and tools only).'),
      files: z.array(z.string().max(500)).max(20).optional().describe('Project files the command needs (relative to the project folder).'),
      outputs: z.array(z.string().max(64)).max(16).optional().describe('File names the command writes into out/ that should come back into media/.'),
      job: z.string().max(40).optional().describe('A job id an earlier call returned: keep waiting for it.'),
      waitSeconds: z.number().min(0).max(600).optional().describe('How long to wait for the result (default 60).'),
    },
    readOnly: false,
    async run(args, env, signal) {
      if (!env.machines) return none();
      try {
        const r = await env.machines.run(args as unknown as MachineRunRequest, env.author().name, env.access ?? 'web', signal);
        const ok = !(r && typeof r === 'object' && (r as { ok?: unknown }).ok === false);
        return text(JSON.stringify(r), !ok);
      } catch (e) {
        return fail(e);
      }
    },
  },
];

/** What the chat's prompt says about them (when the person has the feature). */
export const MACHINES_PROMPT =
  "Render machines: the person can add other computers that run Cutroom's heavy jobs over SSH (Settings > Render machines). Animations, Remove background, Export and Auto captions already go to the first online machine of each job type's list by themselves. You have list_render_machines (names, GPU, online or busy, what waits), add_render_machine (Cutroom always asks the person first; never claim a machine was added unless it says so) and run_on_render_machine (send an animation clip's render or a clip's cut-out to a chosen machine; with All files and tools also a command of your own). You may use machines the person already added without asking; when a job waits because a machine is offline or busy, say so and offer to run it on this computer instead.";
