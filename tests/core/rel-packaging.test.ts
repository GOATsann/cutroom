import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { ensureBinary, installedBinary, packagedWhisper } from '../../src/main/stt/setup';
import { WHISPER_BUILD, WHISPER_SOURCE } from '../../src/main/stt/assets';
import { isProjectPath, isTemplatePath } from '../../src/main/projectsFolder';

// Release packaging (docs/RELEASE.md): the packager's configuration, the deb's scripts and the
// places Cutroom looks for what a release ships must agree.

const root = join(__dirname, '..', '..');
const read = (rel: string) => readFileSync(join(root, rel), 'utf8');
const config = createRequire(__filename)(join(root, 'electron-builder.config.cjs')) as Record<string, any>;
const tmp = mkdtempSync(join(tmpdir(), 'cutroom-rel-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe("a release's prebuilt speech-to-text command (macOS: resources/whisper)", () => {
  // A stand-in command: any small program that links only the system's libraries.
  const shipped = join(tmp, 'shipped');
  mkdirSync(shipped);
  copyFileSync('/bin/echo', join(shipped, 'whisper-cli'));
  const sha = createHash('sha256').update(readFileSync(join(shipped, 'whisper-cli'))).digest('hex');

  it('is installed into Cutroom\'s folder, without a download or a build, when its hash is the recorded one', async () => {
    writeFileSync(join(shipped, 'whisper.json'), JSON.stringify({ build: WHISPER_BUILD, sha256: sha }));
    const dir = join(tmp, 'stt');
    const bin = await ensureBinary(dir, { packaged: shipped });
    expect(bin).toBe(join(dir, 'bin', WHISPER_BUILD, 'whisper-cli'));
    expect(await installedBinary(dir)).toBe(bin);
    expect(createHash('sha256').update(readFileSync(bin)).digest('hex')).toBe(sha);
  });

  it('is not used when its hash, its build or its record is wrong', async () => {
    writeFileSync(join(shipped, 'whisper.json'), JSON.stringify({ build: WHISPER_BUILD, sha256: '0'.repeat(64) }));
    expect(await packagedWhisper(shipped)).toBeNull();
    writeFileSync(join(shipped, 'whisper.json'), JSON.stringify({ build: 'b1', sha256: sha }));
    expect(await packagedWhisper(shipped)).toBeNull();
    writeFileSync(join(shipped, 'whisper.json'), '{');
    expect(await packagedWhisper(shipped)).toBeNull();
    expect(await packagedWhisper(join(tmp, 'nothing-here'))).toBeNull();
  });
});

describe('files opened from outside', () => {
  it('a .cutroom-template is a template, not a project; a .cutroom is a project', () => {
    expect(isTemplatePath('/media/films/Downloads/Build log.cutroom-template')).toBe(true);
    expect(isProjectPath('/media/films/Downloads/Build log.cutroom-template')).toBe(false);
    expect(isTemplatePath('/media/films/Trip/Trip.cutroom')).toBe(false);
    expect(isProjectPath('/media/films/Trip/Trip.cutroom')).toBe(true);
    expect(isTemplatePath('--flag.cutroom-template')).toBe(false);
  });

  it('both are registered with the system (macOS, Linux mime types, Windows)', () => {
    const exts = (config.fileAssociations as { ext: string; mimeType: string }[]).map((a) => [a.ext, a.mimeType]);
    expect(exts).toEqual([
      ['cutroom', 'application/x-cutroom-project'],
      ['cutroom-template', 'application/x-cutroom-template'],
    ]);
  });
});

describe('the packager configuration', () => {
  it('ships the macOS tools where Cutroom looks for them, signed before packing (never re-signed)', () => {
    const mac = config.mac.extraResources as { from: string; to: string }[];
    expect(mac.map((r) => r.to).sort()).toEqual(['ffmpeg', 'sdrcopy', 'whisper']);
    for (const r of mac) expect(r.from).toBe(`build/tools/mac-\${arch}/${r.to}`);
    for (const r of mac) expect((config.mac.signIgnore as string[]).some((s) => new RegExp(s).test(`/Cutroom.app/Contents/Resources/${r.to}/x`))).toBe(true);
    // The places the code reads (src/main/index.ts).
    const main = read('src/main/index.ts');
    expect(main).toContain("toolsIn(join(process.resourcesPath, 'ffmpeg'))");
    expect(main).toContain("packagedDir: join(process.resourcesPath, 'sdrcopy')");
    expect(main).toContain("packaged: join(process.resourcesPath, 'whisper')");
  });

  it("unpacks the Agent SDK's native command from app.asar, where the app points the SDK", () => {
    expect(config.asarUnpack).toContain('node_modules/@anthropic-ai/claude-agent-sdk-*/**');
    expect(read('src/main/index.ts')).toContain("join(process.resourcesPath, 'app.asar.unpacked', 'node_modules', '@anthropic-ai')");
  });

  it('is unsigned (ad hoc, no hardened runtime) without the signing secrets', () => {
    if (!process.env.CSC_LINK && !process.env.CSC_NAME) {
      expect(config.mac.identity).toBe('-');
      expect(config.mac.hardenedRuntime).toBe(false);
      expect(config.mac.notarize).toBe(false);
    }
    expect(config.mac.entitlements).toBe(join(root, 'build', 'entitlements.mac.plist'));
    expect(read('build/entitlements.mac.plist')).not.toContain('audio-input');
  });

  it('gives the app and its helpers no hardened-runtime exception but the JIT', () => {
    for (const file of ['build/entitlements.mac.plist', 'build/entitlements.mac.inherit.plist']) {
      expect([...read(file).matchAll(/<key>([^<]+)<\/key>/g)].map((m) => m[1]), file).toEqual(['com.apple.security.cs.allow-jit']);
    }
    expect(config.mac.signIgnore.join(' ')).toContain('claude-agent-sdk');
  });

  it('the release workflow starts every packaged app before it makes a draft', () => {
    const workflow = read('.github/workflows/release.yml');
    expect(workflow.match(/scripts\/check-packaged-app\.mjs/g)).toHaveLength(3);
  });

  it("the deb sets Chromium's sandbox up: the helper root-owned 4755, and the AppArmor profile for the installed path", () => {
    const post = read(config.deb.afterInstall);
    expect(post).toContain('chown root:root "$APP_DIR/chrome-sandbox"');
    expect(post).toContain('chmod 4755 "$APP_DIR/chrome-sandbox"');
    expect(post).toContain('APP_DIR=/opt/Cutroom');
    expect(post).toContain('apparmor_parser --replace');
    // electron-builder fills in ${...} macros in these scripts: they use none.
    for (const f of [config.deb.afterInstall, config.deb.afterRemove]) expect(read(f)).not.toMatch(/\$\{/);
    const profile = read('build/linux/apparmor/cutroom');
    expect(profile).toContain(`profile cutroom /opt/Cutroom/${config.linux.executableName} flags=(unconfined)`);
    expect(profile).toContain('userns,');
    expect(config.linux.extraResources).toEqual([{ from: 'build/linux/apparmor', to: 'apparmor' }]);
  });

  it("the AppImage starts with its sandbox when Cutroom's AppImage profile is installed, and never silently without it", () => {
    // The launcher's "unshare -Ur true" question is answered for Cutroom by the shim next to it.
    expect(config.linux.extraFiles).toEqual([{ from: 'build/linux/appimage/unshare', to: 'unshare' }]);
    const shim = read('build/linux/appimage/unshare');
    expect(shim).toContain('[ -f /etc/apparmor.d/cutroom-appimage ] && exit 0');
    expect(shim).toContain('exec /usr/bin/unshare "$@"');
    expect(read('build/linux/cutroom-appimage.apparmor')).toContain('profile cutroom-appimage /tmp/{.mount_Cutroo*,appimage_extracted_*}/cutroom flags=(unconfined)');
    expect(read('docs/INSTALL.md')).toContain('sudo cp cutroom-appimage.apparmor /etc/apparmor.d/cutroom-appimage');
    // --no-sandbox (the launcher's fallback) is refused by a release unless the person opts in.
    expect(read('src/main/index.ts')).toContain("app.isPackaged && process.platform === 'linux' && app.commandLine.hasSwitch('no-sandbox') && process.env.CUTROOM_NO_SANDBOX !== '1'");
  });
});

describe('the native tool builds use the pins the app uses', () => {
  it("whisper-cli: release b5907's source archive and hash (src/main/stt/assets.ts)", () => {
    const sh = read('scripts/build-whisper-mac.sh');
    expect(sh).toContain(`BUILD=${WHISPER_BUILD}`);
    expect(sh).toContain(`SRC_SHA=${WHISPER_SOURCE.sha256}`);
    expect(WHISPER_SOURCE.url).toBe(`https://github.com/ggml-org/whisper.cpp/archive/refs/tags/${WHISPER_BUILD}.tar.gz`);
  });

  it("the Apple helper's key and version answer are read from appleCopy.ts by the lines the build script reads", () => {
    const ts = read('src/main/appleCopy.ts');
    expect(ts).toMatch(/^export const APPLE_COPY_VERSION = [0-9]+;$/m);
    expect(ts).toMatch(/^const HELPER_SAYS = '[^']+';$/m);
  });

  it('ffmpeg: the release build makes the folder build the app looks for', () => {
    const sh = read('scripts/build-ffmpeg-mac.sh');
    expect(sh).toContain(`BUILD=${read('src/main/ffmpegBundle.ts').match(/FFMPEG_MAC_BUILD = '([^']+)'/)?.[1]}`);
  });

  it('build/tools.json names every file the release stages', () => {
    const pins = JSON.parse(read('build/tools.json')) as { files: Record<string, unknown> };
    expect(Object.keys(pins.files).sort()).toEqual(['ffmpeg-mac-arm64.tar.gz', 'ffmpeg-mac-x64.tar.gz', 'sdrcopy-mac-universal.tar.gz', 'whisper-mac-arm64.tar.gz', 'whisper-mac-x64.tar.gz']);
  });
});
