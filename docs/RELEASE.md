# Releasing Cutroom

How a release of Cutroom is built, what each piece does, what a maintainer sets up later (signing),
and the checklist of what is still open. Users' side: [INSTALL.md](INSTALL.md).

## The pieces

| Piece | What it does |
|---|---|
| `.github/workflows/build-tools.yml` | Builds the macOS native tools on GitHub's Macs and publishes them as a `tools-N` prerelease of this repository, with SHA-256s. Run by hand, only when a tool changes. |
| `build/tools.json` | Pins the tools release: its tag and the SHA-256 of each file. The app release refuses a file that does not match. |
| `.github/workflows/release.yml` | Packages the app on macOS (arm64, x64), Linux (x64, arm64) and Windows (x64), and for a version tag makes a draft GitHub Release with notes. |
| `electron-builder.config.cjs` | The packager's settings: app id `dev.cutroom.app`, the name Cutroom, icons, file types, what goes in the app, signing, the Linux install steps. |
| `scripts/stage-mac-tools.mjs` | Checks the downloaded tools against `build/tools.json`, unpacks them to `build/tools/mac-<arch>/`, signs them, checks they run. |
| `scripts/after-pack.cjs` | Fails a build whose app lacks something Cutroom needs at run time (electron-builder itself only warns). |
| `scripts/release-notes.mjs` | The draft's notes: install steps (from INSTALL.md), the version's section of `CHANGELOG.md`, and where the licences and the source of the GPL parts are (from `build/tools.json`). It fails when `CHANGELOG.md` has no section for the version. |
| `build/linux/` | The deb's after-install and after-remove steps, the AppArmor profiles, the AppImage's `unshare` answer (see "Linux sandbox"). |
| `build/entitlements.mac*.plist` | The hardened-runtime entitlements used once the app is signed. |

## The macOS tools: inside the app (the choice)

A Mac release needs three programs Cutroom cannot get from anyone else: ffmpeg with libplacebo and
MoltenVK (no published macOS ffmpeg has libplacebo), whisper-cli (whisper.cpp publishes no macOS
command) and the Apple helper `cutroom-sdrcopy`. They are built by `build-tools.yml`, self-contained
(they link only `/usr/lib` and `/System`; the build fails otherwise), for macOS 12 and later.
The app itself needs macOS 13 or later, because the Electron version it uses does
(`minimumSystemVersion` in `electron-builder.config.cjs`).

**Chosen: they ship inside Cutroom.app** (`Contents/Resources/ffmpeg`, `whisper`, `sdrcopy`), where
Cutroom already looks first. The other way, downloading them at first start like Linux and Windows
do, was weighed:

| | Inside the app (chosen) | Download at first start |
|---|---|---|
| Size | About 70 MB more per download (ffmpeg 61 MB, whisper-cli 8 MB, helper 0.3 MB) on an app of about 800 MB | Smaller download |
| First start | Works at once, also offline | Needs the network; HDR clips and captions wait for it |
| Gatekeeper | Signed and notarized with the app, sealed by its signature | Each program would need its own signing and notarization, and Cutroom would have to handle the quarantine of what it downloads |
| Versions | Exactly the tools the app was tested with | A second thing to keep in step |

Linux and Windows keep downloading at first start (unchanged): ffmpeg from BtbN's pinned build and
whisper-cli from whisper.cpp's official release, both published by their projects and pinned by
SHA-256 in the code (`src/main/ffmpegBundle.ts`, `src/main/stt/assets.ts`). Those packages are
already large (deb 264 MB, AppImage 335 MB, mostly Electron and the Agent SDK's command).

How the hash check works for whisper-cli: `whisper.json` next to it records its SHA-256 as shipped
(the staging step signs the tools first, then writes the hash, and electron-builder leaves them
alone: `signIgnore`). At first start Cutroom copies the command into its data folder only if the
hash matches (`ensureBinary`'s packaged command); from then on the usual checks run before every use.

## Before every release

- **Electron:** use the newest patch release of the Electron major that Cutroom is on (`electron` in
  `package.json`, then `npm install` to refresh the lockfile). Electron's patch releases carry
  Chromium security fixes, and Cutroom shows media files and runs agent-written animation code in
  Chromium. Run the tests once after the bump.
- **ffmpeg for Linux and Windows:** re-pin to a newer month-end build of BtbN's FFmpeg-Builds
  (`BTBN_TAG` and the hashes in `src/main/ffmpegBundle.ts`, the same name in
  `LICENSES/native-tools.md`, and the render machine pins that reuse it). That project keeps only
  the last build of each month, for two years. The pin `autobuild-2026-11-30-12-45` goes away
  around November 2028; from then on the first-start download and the pointer to its sources would
  both fail for every installer that still uses it. Pick a month-end build, never a daily one
  (those are kept for 14 days).
- **Changelog:** add the version's section to `CHANGELOG.md` (step 2 below).
- **The update check's domain:** check that `theonlygoatsan.com` has auto-renew and the registrar
  lock turned on. Every released Cutroom asks that domain for the newest version, so a lapsed
  domain could show users a false update notice.
- **The update address answers:** before the first packaged release, and before every one after
  it, open `https://www.theonlygoatsan.com/api/cutroom/latest?v=0.1.0&os=mac&arch=arm64` and check
  that it answers with the newest version. Every packaged Cutroom asks this address, and
  `docs/PRIVACY.md` describes what the server behind it counts.
- **Tools releases stay up:** never delete a `tools-N` release that a published version was built
  from. It holds the source of the GPL ffmpeg in the macOS app (`sources-mac-tools.tar.gz`), and
  the release notes and INSTALL.md point users to it.

## Cutting a release

1. **Tools (only when a tool changed, and once before the first release).** Push a new tools tag on
   the commit to build from: `git tag tools-1 origin/main && git push origin tools-1` (then `tools-2`,
   ...). Or Actions > Build native tools > Run workflow with that tag, or
   `gh workflow run build-tools.yml -f tag=tools-1 --ref <branch>`. About 40 to 90 minutes (ffmpeg
   with x265 is the long part). When it is green, its summary shows a `tools.json`: commit it as
   `build/tools.json`.
2. **Version and changelog.** Set `"version"` in `package.json` (for example `0.1.0`). In
   `CHANGELOG.md`, add the version's section in user words, or rename the open one:
   `## [0.1.0] - 2027-01-10` (replace "Unreleased" with the date). The notes script reads that
   section and stops the draft when it is missing. Merge to main.
3. **Tag.** `git tag v0.1.0 && git push origin v0.1.0`. The tag must be `v` + the package version,
   or the workflow stops.
4. **Wait for the Release workflow** (about 20 to 40 minutes). It makes a **draft** release named
   "Cutroom 0.1.0" with every file, `SHA256SUMS` and `cutroom-appimage.apparmor`.
5. **Check the draft**: edit the notes (they hold the version's CHANGELOG section and the licence
   and source pointers), download
   the Mac build and open it once as a user would (INSTALL.md), then press Publish.

**A test run without a tag**: Actions > Release > Run workflow on any branch (or
`gh workflow run release.yml --ref <branch>`); untick the systems you do not want. It builds the
same files and keeps them as the run's artifacts (Summary page), and makes no release. The Mac jobs
need step 1 done first. GitHub offers "Run workflow" only for workflow files that are on the default
branch: for a workflow change that is not on the default branch yet, test with tags instead (a `tools-N` tag for the tools; a test
tag `v0.1.0-test.1` (`v` + the package version + `-test.N`) for the app, which makes the same draft
release, to delete afterwards with `gh release delete v0.1.0-test.1 --cleanup-tag`).

### What each workflow does

**build-tools.yml** (macOS 15 runners: arm64, and `macos-15-intel` for x64):
- `ffmpeg` (per architecture): `scripts/build-ffmpeg-mac.sh --release`. x264 (pinned commit), x265 4.3
  (8, 10 and 12 bit in one static library), zimg 3.0.6 and the Vulkan headers are built from pinned
  sources, then glslang, libplacebo and ffmpeg 9.1 as in development; MoltenVK 1.4.2 next to it. It
  checks that nothing links outside the system and that the libplacebo filter is there. The GPU
  proof (libplacebo draws a frame through MoltenVK) is only a warning there: GitHub's virtual Macs
  may have no Metal device (see the checklist). Licence texts go in `ffmpeg/licenses/`; the exact
  sources of the arm64 job are packed as `sources-mac-tools.tar.gz` (GPL).
- `whisper` (per architecture): `scripts/build-whisper-mac.sh`: release b5907, the same flags as the
  build Cutroom makes on a Mac in development (static, Metal with its shaders inside, no OpenMP).
- `sdrcopy`: `scripts/build-sdrcopy-mac.sh`: one universal file (arm64 + x86_64), with its key
  (`apple1-<hash of the Swift source>`, as `appleHelperKey`).
- `publish`: a `tools-N` prerelease (never marked latest) with the five archives, the sources,
  `SHA256SUMS` and `tools.json`.

**release.yml**:
- `version`: reads `package.json`; for a tag, checks the tag is `v<version>`.
- `mac` (arm64 on macos-15, x64 on macos-15-intel: each on its own architecture, because npm installs
  only that architecture's Agent SDK command): `npm ci`, `npm run build`, downloads the pinned tools
  (`gh release download`), stages them (hash check, signing, run check), `electron-builder --mac` (dmg
  and zip), verifies the bundle's signature.
- `linux` (x64 on ubuntu-24.04, arm64 on ubuntu-24.04-arm; arm64 only when the repository is public or
  a hand run ticks `linux_arm64`, since private repositories pay for those runners): deb and AppImage; checks the deb's
  after-install step and that the sandbox helper and the AppArmor profile are in it.
- `windows` (x64): NSIS installer. Built, never run.
- `draft` (tags only): the files, `SHA256SUMS`, the AppImage's AppArmor profile, the notes; `gh release
  create --draft`.

## Signing later

Nothing to do now: without the secrets the Mac app is signed ad hoc (Apple silicon runs nothing
unsigned), with the hardened runtime off, and users open it once by hand (INSTALL.md). When the
secrets are there the same workflow signs, turns the hardened runtime on and notarizes, with no
change to any file.

**Before the first signed build: narrow the hardened-runtime entitlements.** Today
`build/entitlements.mac.inherit.plist` gives five exceptions to every nested program that
electron-builder signs, including Electron's own helpers. The helpers need only `allow-jit`. The
other four (`allow-unsigned-executable-memory`, `disable-executable-page-protection`,
`allow-dyld-environment-variables`, `disable-library-validation`) are for the Agent SDK's `claude`
command alone, and on the helpers they would let another local program load its own library into a
notarized Cutroom helper. None of this has an effect while the app is signed ad hoc, because the
hardened runtime is off. Do this before the secrets are added:

1. Reduce `build/entitlements.mac.inherit.plist` to `com.apple.security.cs.allow-jit`.
2. Decide how the `claude` command is signed. It is Anthropic's program and arrives signed by
   Anthropic. Add its path
   (`Contents/Resources/app.asar.unpacked/node_modules/@anthropic-ai/claude-agent-sdk-darwin-*/claude`)
   to `mac.signIgnore` so electron-builder leaves it as published, and have `scripts/after-pack.cjs`
   compare its SHA-256 with the file in the npm package. If it turns out that it must be signed again
   to run inside the app, sign it in a step of your own with a separate plist that holds the five
   entitlements, as `scripts/stage-mac-tools.mjs` does for the tools.
3. Try it on a throwaway signed build first. This has not been tested with electron-builder 26:
   check that the chat starts, that the tools run, and that notarization accepts the bundle.

**macOS** (needs the Apple Developer Program, \$99 a year, enrolled as a person or a company):
1. developer.apple.com > Certificates > + > **Developer ID Application**. Make the request with
   Keychain Access (Certificate Assistant > Request a Certificate From a Certificate Authority),
   download the certificate and double-click it.
2. Keychain Access > My Certificates > the "Developer ID Application: <name> (<team id>)" entry >
   Export as a `.p12` with a strong password.
3. appleid.apple.com > Sign-In and Security > App-Specific Passwords > make one for "Cutroom notarize".
4. Repository Settings > Secrets and variables > Actions > New repository secret, five times:
   - `CSC_LINK`: the `.p12` as base64 (`base64 -i cutroom.p12 | pbcopy`)
   - `CSC_KEY_PASSWORD`: the `.p12`'s password
   - `APPLE_ID`: the Apple ID's email
   - `APPLE_APP_SPECIFIC_PASSWORD`: the password from step 3
   - `APPLE_TEAM_ID`: the 10-character team id (developer.apple.com > Membership)
5. Run the Release workflow by hand once and check: the bundle check says `TeamIdentifier=<team>`
   and `Runtime`; open the dmg on another Mac with no warning; Cutroom finds its tools (Settings >
   Captions sets up without building; an HDR clip previews), and the chat starts (the Agent SDK's
   command runs under the hardened runtime).

What then happens: the workflow imports the certificate into a temporary keychain and
`stage-mac-tools.mjs` signs ffmpeg, ffprobe, libMoltenVK, whisper-cli and the helper with the hardened
runtime, a secure timestamp and no entitlements; electron-builder signs the rest with
`build/entitlements.mac.plist` (the app: JIT for V8) and `build/entitlements.mac.inherit.plist` (every
other program in the app; see the step above about narrowing it first), then notarizes and staples.

**Windows** (optional; unsigned installers make SmartScreen warn): an OV or EV code-signing
certificate as a `.pfx`, then secrets `WIN_CSC_LINK` (base64 of the `.pfx`) and
`WIN_CSC_KEY_PASSWORD`. (Azure Trusted Signing is the cheaper path today; electron-builder supports
it with `win.azureSignOptions`, which would need a few lines in the config.)

## Linux sandbox

Cutroom always runs in Chromium's sandbox. On Ubuntu 23.10 and later AppArmor refuses user
namespaces to unconfined programs, so:

- **deb**: the after-install step (`build/linux/after-install.sh`) makes `/opt/Cutroom/chrome-sandbox`
  root-owned with mode 4755, and where AppArmor 4 is present copies `build/linux/apparmor/cutroom`
  (Cutroom's path, `userns` allowed, unconfined otherwise) to `/etc/apparmor.d/cutroom` and loads it.
  The after-remove step takes both away (not on upgrade).
- **AppImage**: it cannot carry a setuid file or install a profile. electron-builder's launcher
  (AppRun) runs `unshare -Ur true` and, when that fails, starts the app with `--no-sandbox`. On Ubuntu
  24.04 that always fails, even with a profile for Cutroom, because the test runs `/usr/bin/unshare`.
  So the AppImage carries its own `unshare` (`build/linux/appimage/unshare`; AppRun puts the
  AppImage's folder first on PATH) that answers for Cutroom: yes when user namespaces work, or when
  `/etc/apparmor.d/cutroom-appimage` is installed (the release's `cutroom-appimage.apparmor`,
  INSTALL.md); otherwise no.
- **And the app refuses `--no-sandbox`**: a release on Linux started with it shows how to install the
  profile (or to use the deb) and quits, unless `CUTROOM_NO_SANDBOX=1` is set (INSTALL.md explains
  the risk). Development builds are not affected.

## Local checks (no CI)

- Linux packages: on a Linux computer with the dependencies installed,
  `npm run build && npx electron-builder --config electron-builder.config.cjs --linux deb AppImage --x64 --dir`
  (or without `--dir` for the files).
- macOS app folder (no dmg): stage tools first. For a test on your own Mac only,
  `node scripts/stage-mac-tools.mjs --arch arm64 --local --sdrcopy <folder from scripts/build-sdrcopy-mac.sh> --sign -`
  uses this Mac's development builds (their ffmpeg links Homebrew: never ship that), then
  `npx electron-builder --config electron-builder.config.cjs --mac --arm64 --dir`.
- electron-builder collects the production packages with `npm ls`: a `node_modules` that is a link to
  another checkout's confuses it (packages go missing; `scripts/after-pack.cjs` catches the Agent SDK
  one). Package from a checkout with its own `node_modules`.

## Checklist (open before the first public release)

Done and open items:

- [x] macOS ffmpeg self-contained, pinned and hash-checked: built by `build-tools.yml`, pinned in
  `build/tools.json`, shipped inside the app.
- [ ] **A public tools release in this repository.** `build/tools.json` names the tools release
  (`repo` and `tag`) and the SHA-256 of each file, and `release.yml` downloads that release from the
  repository it runs in. Before the first macOS build here, that release must exist in this
  repository and be public, with `sources-mac-tools.tar.gz` attached: the macOS app ships a GPL
  ffmpeg, and its source has to be downloadable by anyone who can download the app. Run
  `build-tools.yml` here and commit the `tools.json` it prints (a new build has new hashes; never
  edit them by hand). Do not upload tools files that were built before the build scripts put the
  licence texts, `MODIFICATIONS.txt` and the build script into the archives: the hashes pinned in
  `build/tools.json` today are of such files, and `LICENSES/native-tools.md` and the release notes
  promise those texts. Until then the macOS packaging job stops at "Download the
  pinned tools".
- [ ] **The GPU proof of the CI-built ffmpeg on a real Mac**: GitHub's Macs may have no Metal device.
  On an Apple silicon Mac (and an Intel one if there is one): download `ffmpeg-mac-<arch>.tar.gz`
  from the tools release, unpack it, and run
  `ffmpeg/ffmpeg -v error -init_hw_device vulkan -f lavfi -i color=c=gray:s=64x64:d=0.1 -vf libplacebo=tonemapping=hable:colorspace=bt709:color_primaries=bt709:color_trc=bt709:range=tv:format=yuv420p -frames:v 1 -f null -`
  (no output means it drew). Then an HDR clip in the packaged app.
- [x] Apple helper prebuilt (universal, macOS 12+), its key as the app computes it, shipped in
  `resources/sdrcopy`; signed with the app's identity once signing is set up.
- [x] whisper-cli for macOS prebuilt and shipped; the app installs it by its recorded hash instead of
  building. Linux and Windows: the official pinned release archives (unchanged; Windows not run).
- [x] Linux deb sets `chrome-sandbox` root:4755 and installs the AppArmor profile; AppImage: profile
  file in the release, the `unshare` answer, `--no-sandbox` refused unless chosen.
  **Not run with root yet.** To check on Ubuntu 24.04: install the deb with
  `sudo apt install ./Cutroom-0.1.0-linux-amd64.deb`, start `cutroom`, check
  `ls -l /opt/Cutroom/chrome-sandbox` (`-rwsr-xr-x root root`) and `sudo aa-status | grep cutroom`,
  then `sudo apt remove cutroom` (both gone). And the AppImage profile:
  `sudo cp build/linux/cutroom-appimage.apparmor /etc/apparmor.d/cutroom-appimage && sudo apparmor_parser --replace /etc/apparmor.d/cutroom-appimage`,
  then start the AppImage with `--appimage-extract-and-run` and no `CUTROOM_NO_SANDBOX`: it should
  start (sandboxed).
- [x] Icons (`resources/icons`, made by `npm run icons` from `resources/brand`) wired in for every
  system; file types `.cutroom` (projects) and `.cutroom-template` (a double-click imports the
  template after a question) registered.
- [x] `LICENSES/` shipped (`Contents/Resources/LICENSES`, `resources/LICENSES`), with
  `LICENSES/native-tools.md` for the tools; ffmpeg's licence texts in `resources/ffmpeg/licenses/`.
- [x] **Cutroom's own licence**: Apache License 2.0 (`LICENSE`, `NOTICE`, `package.json`), shipped in the app
  next to `LICENSES/`. The ffmpeg in the macOS app is under the GPL, version 3 or later, which is fine
  next to it as long as its sources stay offered: the tools release carries them, the release notes and
  INSTALL.md point to them, and that tools release must stay public for as long as any installer built
  from it is offered.
- [ ] **First green run of both workflows.** Not runnable locally; checked with actionlint and
  shellcheck. The x265 high-bit-depth assembly on arm64 and the Intel runner label
  (`macos-15-intel`) are first exercised there.
- [ ] **Linux arm64**: `ubuntu-24.04-arm` runners are free for public repositories. A private fork
  needs a paid runner, or unticks that job in a test run.
- [ ] **macOS x64** builds are made on Intel runners and not opened on an Intel Mac yet.
- [ ] **Windows**: built, never installed or run (the ffmpeg and whisper downloads there are also
  untested).
- [ ] **Signing and notarization** (above). First narrow `entitlements.mac.inherit.plist` to
  `allow-jit` and settle how the Agent SDK's `claude` command is signed ("Signing later" has the
  steps). Then check that the `claude` command and the tools run under the hardened runtime.
- [ ] **The stdio MCP command** (`cutroom mcp --project`) needs this checkout's `bin/cutroom.mjs`
  and Node; a release does not ship it, so its Agents page offers the HTTP connection only. A
  release launcher for it (the app's own binary with `ELECTRON_RUN_AS_NODE`) is the next step.
- [ ] **Size**: the Mac app is about 800 MB unpacked: Electron 253 MB, the Agent SDK's native
  `claude` command 368 MB (one per system; the musl copy is left out on Linux), app code 96 MB,
  tools 70 MB.
- [ ] **No auto-update**: `publish` is off; users download new versions. (electron-updater could use
  the GitHub releases later; it needs signed Mac builds.)
- [ ] **AppImage and FUSE**: electron-builder's default AppImage runtime needs libfuse2, which Ubuntu
  24.04 lacks by default (INSTALL.md says how). Its newer static runtime (`toolsets.appimage:
  "1.0.3"`, marked beta) does not; worth trying once it is stable.
- [ ] The packaged app and a development checkout share the data folder (`cutroom` /
  `Cutroom`), as before.
- [ ] A template opened from the Finder while the Templates page is open shows up there after the
  page is opened again.
