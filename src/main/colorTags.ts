import { execFile } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { FORMAT_WHITELIST, findTool, probeSlot } from './ffprobe';

/** What a video file says about its picture: size, pixel format and colour tags ('' when a tag is missing). */
export interface ColorTags {
  width: number;
  height: number;
  pixFmt: string;
  primaries: string;
  transfer: string;
  matrix: string;
  range: string;
}

interface ProbeStream {
  pix_fmt?: string;
  width?: number;
  height?: number;
  color_primaries?: string;
  color_transfer?: string;
  color_space?: string;
  color_range?: string;
}

/** The colour tags of a file's first video stream (by ffprobe), or null when it cannot be read. */
export function colorTags(path: string): Promise<ColorTags | null> {
  return probeSlot(
    () =>
      new Promise((resolve) => {
        const ffprobe = findTool('ffprobe');
        if (!ffprobe || !isAbsolute(path)) return resolve(null);
        const args = ['-v', 'error', '-protocol_whitelist', 'file', '-format_whitelist', FORMAT_WHITELIST, '-select_streams', 'v:0', '-show_entries', 'stream=pix_fmt,width,height,color_primaries,color_transfer,color_space,color_range', '-print_format', 'json', `file:${path}`];
        execFile(ffprobe, args, { timeout: 30_000, maxBuffer: 1024 * 1024 }, (err, stdout) => {
          if (err) return resolve(null);
          try {
            const s = (JSON.parse(stdout) as { streams?: ProbeStream[] }).streams?.[0];
            if (!s?.width || !s.height) return resolve(null);
            const tag = (v: string | undefined) => (v && v !== 'unknown' ? v : '');
            resolve({ width: s.width, height: s.height, pixFmt: s.pix_fmt ?? 'yuv420p', primaries: tag(s.color_primaries), transfer: tag(s.color_transfer), matrix: tag(s.color_space), range: tag(s.color_range) });
          } catch {
            resolve(null);
          }
        });
      }),
  );
}
