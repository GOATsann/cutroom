// Cutroom's app icons, made from the one master mark (resources/brand/cutroom-mark.svg): the
// orange rounded square with the cut through it that the titlebar and Home show.
//
//   node scripts/make-icons.mjs
//
// Writes (and overwrites):
//   resources/icons/cutroom.icns        macOS (Apple's icon grid: an 824 px body on 1024, with a soft
//                                       shadow and a little light from above); only on macOS (iconutil)
//   resources/icons/cutroom.ico         Windows, 16-256 px (PNG entries)
//   resources/icons/linux/NxN.png       Linux, 16-512 px (window icon and electron-builder's set)
//   resources/icons/cutroom-1024.png    the macOS-style icon at 1024 px (stores, the dev Dock icon)
//   resources/brand/cutroom-mark-512.png  the flat mark at 512 px (the website)
//
// The pictures are drawn by Chromium (the Electron in node_modules, in a hidden window): the SVG
// is drawn at each size from the vector, so every size is sharp. No other tools or packages are
// needed. The same Electron gives the same bytes, so a re-run changes nothing unless the mark did.
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const BRAND = join(root, 'resources', 'brand');
const ICONS = join(root, 'resources', 'icons');

// Run under Node: start Electron on this same file and pass its exit code on.
if (!process.versions.electron) {
  const electron = createRequire(join(root, 'package.json'))('electron');
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const r = spawnSync(electron, [fileURLToPath(import.meta.url)], { stdio: 'inherit', env });
  process.exit(r.status ?? 1);
}

/** The master's plate (rounded square) and cut (a straight stroke with round ends). */
function readMark(svg) {
  const attrs = (tag) => {
    const m = svg.match(new RegExp(`<${tag}\\b([^>]*?)/?>`));
    if (!m) throw new Error(`The master mark has no <${tag}>.`);
    return Object.fromEntries([...m[1].matchAll(/([\w-]+)="([^"]*)"/g)].map((a) => [a[1], a[2]]));
  };
  const rect = attrs('rect');
  const path = attrs('path');
  if (!/^M[\d.\s,-]+$/.test(path.d ?? '')) throw new Error('The cut must be a plain line (M x y x y ...).');
  const nums = path.d.slice(1).trim().split(/[\s,]+/).map(Number);
  const points = [];
  for (let i = 0; i + 1 < nums.length; i += 2) points.push([nums[i], nums[i + 1]]);
  return {
    plate: { x: +rect.x, y: +rect.y, w: +rect.width, h: +rect.height, rx: +rect.rx, fill: rect.fill },
    cut: { points, width: +path['stroke-width'], color: path.stroke },
  };
}

const hex = (c) => [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16));
/** `c` mixed with white (t > 0) or black (t < 0). */
function mix(c, t) {
  const to = t > 0 ? 255 : 0;
  return `#${hex(c)
    .map((v) => Math.round(v + (to - v) * Math.abs(t)).toString(16).padStart(2, '0'))
    .join('')}`;
}

/**
 * The flat mark at `size` px: the master with its margin (a 20th each side) rounded to whole
 * pixels, so the plate's edges stay sharp; 32 px and less have no margin (every pixel counts).
 */
function flatSvg(master, m, size) {
  const margin = size <= 32 ? 0 : Math.round(size / 20);
  const u = m.plate.w / (size - 2 * margin);
  const view = [m.plate.x - margin * u, m.plate.y - margin * u, m.plate.w + 2 * margin * u, m.plate.h + 2 * margin * u].map((v) => +v.toFixed(4)).join(' ');
  return master.replace(/viewBox="[^"]*"/, `viewBox="${view}"`).replace(/ width="[^"]*"/, ` width="${size}"`).replace(/ height="[^"]*"/, ` height="${size}"`);
}

/**
 * The app icon on Apple's grid: a 1024 canvas, the body 824 px from (100, 100) with Apple's corner
 * radius (the margin rounded to whole pixels), the master's cut scaled with it. Depth, kept subtle: the face a touch lighter at the top
 * than at the foot (the mark's own orange in the middle), a thin light rim along the top, a soft
 * shadow under the body, and a faint light lip under the cut, as if it were cut into the face.
 * Small sizes (32 px and less) drop the shadow and rim, which would only blur.
 */
function appSvg(m, size) {
  const small = size <= 32;
  const S = 1024;
  // Apple's margin is 100 of 1024; it is rounded down to whole pixels at each size, so the body's
  // edges stay sharp in the small pictures (16 px: 14 px body, 32 px: 26 px).
  const O = (Math.floor((size * 100) / S) * S) / size;
  const B = S - 2 * O;
  const R = (185.4 * B) / 824;
  const k = B / m.plate.w;
  const line = m.cut.points.map(([x, y], i) => `${i ? 'L' : 'M'}${(O + (x - m.plate.x) * k).toFixed(2)} ${(O + (y - m.plate.y) * k).toFixed(2)}`).join(' ');
  const w = (m.cut.width * k).toFixed(2);
  const face = m.plate.fill;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${S} ${S}" width="${size}" height="${size}">
  <defs>
    <linearGradient id="face" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="${mix(face, 0.1)}"/>
      <stop offset="1" stop-color="${mix(face, -0.08)}"/>
    </linearGradient>
    <linearGradient id="rim" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#ffffff" stop-opacity="0.45"/>
      <stop offset="0.12" stop-color="#ffffff" stop-opacity="0"/>
    </linearGradient>
    <filter id="shadow" x="-10%" y="-10%" width="120%" height="125%">
      <feGaussianBlur in="SourceAlpha" stdDeviation="12"/>
      <feOffset dy="10"/>
      <feComponentTransfer><feFuncA type="linear" slope="0.32"/></feComponentTransfer>
    </filter>
  </defs>
  ${small ? '' : `<rect x="${O}" y="${O}" width="${B}" height="${B}" rx="${R}" fill="#000" filter="url(#shadow)"/>`}
  <rect x="${O}" y="${O}" width="${B}" height="${B}" rx="${R}" fill="url(#face)"/>
  ${small ? '' : `<rect x="${O + 3}" y="${O + 3}" width="${B - 6}" height="${B - 6}" rx="${R - 3}" fill="none" stroke="url(#rim)" stroke-width="6"/>`}
  ${small ? '' : `<path d="${line}" transform="translate(0 7)" fill="none" stroke="${mix(face, 0.45)}" stroke-opacity="0.55" stroke-width="${w}" stroke-linecap="round"/>`}
  <path d="${line}" fill="none" stroke="${m.cut.color}" stroke-width="${w}" stroke-linecap="round"/>
</svg>`;
}

/** A Windows .ico holding PNG pictures (Windows Vista and later read these at every size). */
function ico(entries) {
  const head = Buffer.alloc(6 + 16 * entries.length);
  head.writeUInt16LE(0, 0);
  head.writeUInt16LE(1, 2);
  head.writeUInt16LE(entries.length, 4);
  let offset = head.length;
  entries.forEach(({ size, png }, i) => {
    const e = 6 + 16 * i;
    head.writeUInt8(size >= 256 ? 0 : size, e);
    head.writeUInt8(size >= 256 ? 0 : size, e + 1);
    head.writeUInt8(0, e + 2);
    head.writeUInt8(0, e + 3);
    head.writeUInt16LE(1, e + 4);
    head.writeUInt16LE(32, e + 6);
    head.writeUInt32LE(png.length, e + 8);
    head.writeUInt32LE(offset, e + 12);
    offset += png.length;
  });
  return Buffer.concat([head, ...entries.map((e) => e.png)]);
}

// Electron: nothing here may await at the top level (an ES module main that awaits app.whenReady()
// before it has finished loading never gets "ready").
void import('electron').then(({ app, BrowserWindow }) => {
  app.dock?.hide();
  // Never hang a terminal or a script: give up after two minutes.
  setTimeout(() => {
    console.error('make-icons: timed out.');
    app.exit(2);
  }, 120_000).unref();
  app.whenReady().then(() => drawAll(app, BrowserWindow));
});

async function drawAll(app, BrowserWindow) {
  const win = new BrowserWindow({ show: false, width: 64, height: 64, webPreferences: { offscreen: true, sandbox: true, contextIsolation: true } });
  await win.loadURL('about:blank');

  /** The SVG drawn at `size` x `size` px as PNG bytes. */
  async function png(svg, size) {
    const src = `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`;
    const url = await win.webContents.executeJavaScript(`(async () => {
      const img = new Image();
      img.src = ${JSON.stringify(src)};
      await img.decode();
      const c = document.createElement('canvas');
      c.width = ${size};
      c.height = ${size};
      c.getContext('2d').drawImage(img, 0, 0, ${size}, ${size});
      return c.toDataURL('image/png');
    })()`);
    return Buffer.from(url.slice(url.indexOf(',') + 1), 'base64');
  }

  let failed = false;
  try {
    const master = readFileSync(join(BRAND, 'cutroom-mark.svg'), 'utf8');
    const m = readMark(master);
    mkdirSync(join(ICONS, 'linux'), { recursive: true });

    // Windows: the flat mark (Windows icons are flat), every size it asks for.
    const winSizes = [16, 20, 24, 32, 40, 48, 64, 128, 256];
    const winPngs = [];
    for (const size of winSizes) winPngs.push({ size, png: await png(flatSvg(master, m, size), size) });
    writeFileSync(join(ICONS, 'cutroom.ico'), ico(winPngs));

    // Linux: the flat mark up to 48 px (panels, title bars), the app icon from 64 px (launchers, docks).
    for (const size of [16, 24, 32, 48, 64, 128, 256, 512]) {
      writeFileSync(join(ICONS, 'linux', `${size}x${size}.png`), await png(size < 64 ? flatSvg(master, m, size) : appSvg(m, size), size));
    }

    writeFileSync(join(ICONS, 'cutroom-1024.png'), await png(appSvg(m, 1024), 1024));
    writeFileSync(join(BRAND, 'cutroom-mark-512.png'), await png(flatSvg(master, m, 512), 512));

    // macOS: an .iconset folder of every size and @2x, made into an .icns by iconutil.
    if (process.platform === 'darwin') {
      const tmp = mkdtempSync(join(tmpdir(), 'cutroom-icons-'));
      try {
        const set = join(tmp, 'cutroom.iconset');
        mkdirSync(set);
        for (const base of [16, 32, 128, 256, 512]) {
          writeFileSync(join(set, `icon_${base}x${base}.png`), await png(appSvg(m, base), base));
          writeFileSync(join(set, `icon_${base}x${base}@2x.png`), await png(appSvg(m, base * 2), base * 2));
        }
        const r = spawnSync('iconutil', ['-c', 'icns', '-o', join(ICONS, 'cutroom.icns'), set], { encoding: 'utf8' });
        if (r.status !== 0) throw new Error(`iconutil failed: ${r.stderr}`);
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    } else {
      console.warn('cutroom.icns is made on macOS only (iconutil); the one in resources/icons is kept.');
    }
    console.log('Icons written to resources/icons and resources/brand.');
  } catch (err) {
    console.error(err);
    failed = true;
  }
  win.destroy();
  app.exit(failed ? 1 : 0);
}
