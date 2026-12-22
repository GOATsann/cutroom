import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { constants as osConstants, setPriority } from 'node:os';
import { fpsArg } from '../../core';

/**
 * The export's copy of an animation: the same frames the render page drew, as ProRes 4444
 * with alpha in a .mov. Every ffmpeg reads its alpha (the Mac build Cutroom ships has no libvpx, and
 * ffmpeg's own VP9 decoder drops the alpha of a WebM), so the export overlays it see-through.
 * Colors go to Y'CbCr with BT.709 in limited range, tagged so, which is how the export reads it.
 */
export function masterArgs(o: { width: number; height: number; fps: number; pixFmt: string; out: string }): string[] {
  return [
    '-v', 'error', '-y',
    '-f', 'rawvideo', '-pix_fmt', o.pixFmt, '-s', `${o.width}x${o.height}`, '-framerate', fpsArg(o.fps), '-i', 'pipe:0',
    '-vf', 'scale=out_color_matrix=bt709:out_range=tv:flags=bicubic+accurate_rnd+full_chroma_int,format=yuva444p10le',
    '-c:v', 'prores_ks', '-profile:v', '4444', '-alpha_bits', '16', '-vendor', 'apl0',
    '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709', '-color_range', 'tv',
    '-an', '-f', 'mov', `file:${o.out}`,
  ];
}

/**
 * An encoder fed raw frames on its stdin. ffmpeg reads its input from that pipe, so it can never
 * outlive Cutroom on its own: when Cutroom goes, the pipe closes and ffmpeg ends. It runs below
 * normal priority, like every background job.
 */
export class MasterEncoder {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly exited: Promise<number>;
  private errText = '';
  frames = 0;

  /**
   * `cwd`: a folder of Cutroom's own (a tool that loads libraries from its current folder can't pick up planted ones).
   * `args`: other encoder arguments for the same kind of pipe (Remove background's matte); `bytesPerPixel` then says the frame size.
   */
  constructor(ffmpeg: string, private readonly o: { width: number; height: number; fps: number; pixFmt: string; out: string; cwd?: string; args?: string[]; bytesPerPixel?: number }) {
    this.child = spawn(ffmpeg, o.args ?? masterArgs(o), { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, ...(o.cwd ? { cwd: o.cwd } : {}) });
    try {
      if (this.child.pid) setPriority(this.child.pid, osConstants.priority.PRIORITY_BELOW_NORMAL);
    } catch {
      // Lowering the priority is a courtesy.
    }
    this.child.stdin.on('error', () => undefined);
    this.child.stdout.resume();
    this.child.stderr.on('data', (d: Buffer) => {
      if (this.errText.length < 4000) this.errText += d.toString();
    });
    this.exited = new Promise((resolve) => {
      this.child.on('error', (e) => {
        this.errText += e.message;
        resolve(-1);
      });
      this.child.on('close', (code) => resolve(code ?? -1));
    });
  }

  /** One frame (width × height × 4 bytes); waits while ffmpeg catches up. */
  async write(pixels: Uint8Array): Promise<void> {
    if (pixels.byteLength !== this.o.width * this.o.height * (this.o.bytesPerPixel ?? 4)) throw new Error(`A frame of the wrong size arrived (${pixels.byteLength} bytes).`);
    this.frames += 1;
    if (!this.child.stdin.write(pixels)) {
      await new Promise<void>((resolve, reject) => {
        const done = () => {
          this.child.stdin.off('drain', done);
          this.child.off('close', gone);
          resolve();
        };
        const gone = () => {
          this.child.stdin.off('drain', done);
          reject(new Error(`The export copy stopped: ${this.errText.trim().slice(0, 300) || 'ffmpeg ended early'}`));
        };
        this.child.stdin.once('drain', done);
        this.child.once('close', gone);
      });
    }
  }

  /** All frames sent: wait for the file. */
  async finish(): Promise<void> {
    this.child.stdin.end();
    const code = await this.exited;
    if (code !== 0) throw new Error(`The copy failed: ${this.errText.trim().slice(0, 300) || `ffmpeg exited with ${code}`}`);
  }

  /** Stop now; resolves once ffmpeg has exited (its unfinished file can then be removed safely). */
  async stop(): Promise<void> {
    try {
      this.child.stdin.destroy();
      this.child.kill('SIGKILL');
    } catch {
      // Already gone.
    }
    await this.exited;
  }
}
