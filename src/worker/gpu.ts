import { execFile } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { CUDA_MIN_DRIVER, type MachineCaps } from '../main/machines/pins';

/**
 * What graphics a render machine has: NVIDIA through nvidia-smi (name, driver, compute
 * capability, memory), Apple silicon, and AMD or Intel by their PCI vendor id (named only: Cutroom has
 * no GPU path for them yet). Test stores the result; each job reads the machine's caps.json.
 */

export type GpuInfo = MachineCaps['gpu'];

function run(cmd: string, args: string[], timeoutMs = 15_000): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 1024 * 1024 }, (err, out) => resolve(err ? null : String(out)));
  });
}

export async function detectGpu(): Promise<GpuInfo> {
  const none: GpuInfo = { vendor: null, name: null, driver: null, computeCap: null, memoryMb: null };
  const smi = await run('nvidia-smi', ['--query-gpu=name,driver_version,compute_cap,memory.total', '--format=csv,noheader,nounits']);
  if (smi) {
    const [name, driver, cap, mem] = smi.split('\n')[0].split(',').map((s) => s.trim());
    if (name) return { vendor: 'nvidia', name, driver: driver || null, computeCap: cap || null, memoryMb: Number(mem) || null };
  }
  if (process.platform === 'darwin' && process.arch === 'arm64') {
    const brand = (await run('sysctl', ['-n', 'machdep.cpu.brand_string']))?.trim() ?? 'Apple silicon';
    return { ...none, vendor: 'apple', name: brand };
  }
  if (process.platform === 'linux') {
    try {
      for (const card of readdirSync('/sys/class/drm').filter((n) => /^card\d+$/.test(n))) {
        const v = readFileSync(join('/sys/class/drm', card, 'device', 'vendor'), 'utf8').trim();
        if (v === '0x1002') return { ...none, vendor: 'amd', name: 'AMD graphics' };
        if (v === '0x8086') return { ...none, vendor: 'intel', name: 'Intel graphics' };
      }
    } catch {
      // No DRM devices (a container without a GPU).
    }
  }
  return none;
}

/** An NVIDIA GPU whose driver runs CUDA 13 (Cutroom's CUDA libraries), on Linux x64. */
export function cudaCapable(g: GpuInfo): boolean {
  return g.vendor === 'nvidia' && process.platform === 'linux' && process.arch === 'x64' && Number(g.driver?.split('.')[0]) >= CUDA_MIN_DRIVER;
}

const CAPS = (tools: string) => join(tools, 'caps.json');

export async function readCaps(tools: string): Promise<MachineCaps | null> {
  try {
    return JSON.parse(await readFile(CAPS(tools), 'utf8')) as MachineCaps;
  } catch {
    return null;
  }
}

export async function writeCaps(tools: string, caps: MachineCaps): Promise<void> {
  await writeFile(CAPS(tools), JSON.stringify(caps, null, 2));
}

/** Ubuntu 23.10+'s AppArmor rule that keeps Chrome's sandbox from making user namespaces. */
export function appArmorRestrictsUserns(): boolean {
  try {
    return existsSync('/proc/sys/kernel/apparmor_restrict_unprivileged_userns') && readFileSync('/proc/sys/kernel/apparmor_restrict_unprivileged_userns', 'utf8').trim() === '1';
  } catch {
    return false;
  }
}

