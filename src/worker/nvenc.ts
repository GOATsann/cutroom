/** The export's x264 arguments for NVENC (the same quality step, as constant-quality VBR). */
export function withNvenc(args: readonly string[]): string[] {
  const i = args.indexOf('libx264');
  const crf = args.indexOf('-crf', i);
  if (i < 1 || args[i - 1] !== '-c:v' || crf < 0 || crf > i + 4) return [...args];
  return [...args.slice(0, i - 1), '-c:v', 'h264_nvenc', '-preset', 'p5', '-tune', 'hq', '-rc', 'vbr', '-cq', String(Number(args[crf + 1]) + 1), '-b:v', '0', ...args.slice(crf + 2)];
}

