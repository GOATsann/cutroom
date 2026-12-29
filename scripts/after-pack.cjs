// electron-builder hooks (electron-builder.config.cjs).
//
// afterPack: before anything is signed or packed into a dmg, deb or installer, the app folder must
// hold what Cutroom looks for at run time, and the license notices that go with it.
// electron-builder only warns when an extraResources source is missing; a release must not ship
// without its tools or its notices, so this fails the build instead.
//
// afterSign: runs after code signing. Both hooks check that the Claude Agent SDK's command is the
// same file, byte for byte, as the one in Anthropic's npm package. It is Anthropic's program and
// must ship as published (LICENSES/claude-agent-sdk.md), so a signing step that rewrites it fails
// the build.
const { createHash } = require('node:crypto');
const { existsSync, readFileSync, readdirSync } = require('node:fs');
const { join } = require('node:path');

const resourcesOf = ({ electronPlatformName, appOutDir, packager }) =>
  electronPlatformName === 'darwin' ? join(appOutDir, `${packager.appInfo.productFilename}.app`, 'Contents', 'Resources') : join(appOutDir, 'resources');

const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');

/**
 * Compares every packed Agent SDK command (app.asar.unpacked/node_modules/@anthropic-ai/
 * claude-agent-sdk-<system>/claude or claude.exe) with the same file in the project's node_modules.
 * Returns how many were checked and what is wrong.
 */
function checkClaudeCommands(resources, projectDir) {
  const problems = [];
  let checked = 0;
  const packed = join(resources, 'app.asar.unpacked', 'node_modules', '@anthropic-ai');
  if (!existsSync(packed)) return { checked, problems: ['app.asar.unpacked/node_modules/@anthropic-ai (the Agent SDK command)'] };
  for (const dir of readdirSync(packed).filter((d) => d.startsWith('claude-agent-sdk-'))) {
    for (const file of ['claude', 'claude.exe']) {
      const inApp = join(packed, dir, file);
      if (!existsSync(inApp)) continue;
      const published = join(projectDir, 'node_modules', '@anthropic-ai', dir, file);
      if (!existsSync(published)) problems.push(`${dir}/${file} is in the app but not in node_modules, so it cannot be compared`);
      else if (sha256(inApp) !== sha256(published)) problems.push(`${dir}/${file} in the app is not the file Anthropic published (its SHA-256 differs from node_modules/@anthropic-ai/${dir}/${file}); it must ship unchanged and must not be signed again`);
      checked += 1;
    }
  }
  if (checked === 0) problems.push('the Agent SDK command (claude) for this system');
  return { checked, problems };
}

/**
 * Every file of the project's skills (resources/skills, and resources/video-skills when it is there,
 * with its SOURCE.json and LICENSE), as paths in the app's resources folder. The app reads them there.
 */
function skillFiles(projectDir) {
  const out = [];
  const walk = (dir, rel) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) walk(join(dir, e.name), `${rel}/${e.name}`);
      else out.push(`${rel}/${e.name}`);
    }
  };
  walk(join(projectDir, 'resources', 'skills'), 'skills');
  const copied = join(projectDir, 'resources', 'video-skills');
  if (existsSync(copied)) {
    walk(copied, 'video-skills');
    for (const must of ['video-skills/SOURCE.json', 'video-skills/LICENSE']) if (!out.includes(must)) out.push(must);
  }
  return out;
}

const projectDirOf = (packager) => packager.projectDir ?? packager.info?.projectDir ?? join(__dirname, '..');

exports.checkClaudeCommands = checkClaudeCommands;
exports.skillFiles = skillFiles;

exports.default = async function afterPack(context) {
  const { electronPlatformName, appOutDir, packager } = context;
  const resources = resourcesOf(context);
  const need = ['app.asar', 'sfx', 'icons', 'LICENSE', 'NOTICE', 'LICENSES/native-tools.md', 'LICENSES/remotion.md', 'LICENSES/THIRD-PARTY-NOTICES.txt'];
  if (electronPlatformName === 'darwin') need.push('ffmpeg/ffmpeg', 'ffmpeg/ffprobe', 'ffmpeg/libMoltenVK.dylib', 'sdrcopy/cutroom-sdrcopy', 'sdrcopy/cutroom-sdrcopy.key', 'whisper/whisper-cli', 'whisper/whisper.json');
  if (electronPlatformName === 'linux') need.push('apparmor/cutroom');
  // The skills agents open (open_skill), file for file.
  need.push(...skillFiles(projectDirOf(packager)));
  const missing = need.filter((rel) => !existsSync(join(resources, rel)));
  if (electronPlatformName === 'linux' && !existsSync(join(appOutDir, 'chrome-sandbox'))) missing.push('chrome-sandbox');
  // The Claude Agent SDK's command for this system, unpacked from app.asar (the chat needs it), unchanged.
  const claude = checkClaudeCommands(resources, projectDirOf(packager));
  const wrong = [...missing, ...claude.problems];
  if (wrong.length) throw new Error(`The packed app is missing or has wrong: ${wrong.join(', ')}. For macOS, stage the tools first (scripts/stage-mac-tools.mjs; docs/RELEASE.md). The third-party notices come from scripts/third-party-notices.mjs.`);
  console.log(`  • afterPack: ${electronPlatformName} app has its resources and notices (${need.length} checked), and ${claude.checked} Agent SDK command(s) as published`);
};

exports.afterSign = async function afterSign(context) {
  const claude = checkClaudeCommands(resourcesOf(context), projectDirOf(context.packager));
  if (claude.problems.length) throw new Error(`After signing: ${claude.problems.join(', ')}.`);
  console.log(`  • afterSign: ${claude.checked} Agent SDK command(s) still as published`);
};
