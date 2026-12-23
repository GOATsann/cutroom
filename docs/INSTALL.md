# Installing Cutroom

Download the file for your computer from the
[release page](https://github.com/GOATsann/cutroom/releases). The release notes repeat the
sections below. To build Cutroom yourself instead, see "Build from source" in the
[README](../README.md#build-from-source).

## macOS

1. Pick the file for your Mac: `arm64` for Apple silicon (M1 and later), `x64` for Intel. Apple
   menu > About This Mac says which (Chip: Apple M... is Apple silicon). Cutroom needs macOS 13 or later.
2. Open the `.dmg` and drag Cutroom to Applications. (The `.zip` holds the same app.)
3. Open it the first time as described below. After that it opens like any app.

**This build is not signed by Apple yet**, so the first time macOS stops it with "Apple could not
verify Cutroom is free of malware" (on macOS 13 and 14: "Cutroom can't be opened because Apple
cannot check it for malicious software", or "because the developer cannot be verified"). That is the message for every app from outside the App Store that is not notarized; it
does not mean something was found. To open it:

- **macOS 15 Sequoia and later:** double-click Cutroom and press Done. Then open System Settings >
  Privacy & Security, scroll down to Security, where it says "Cutroom was blocked to protect your
  Mac", and press **Open Anyway**. Enter your password, then press **Open Anyway** once more.
- **macOS 13 and 14:** in Applications, right-click (or Control-click) Cutroom and choose **Open**,
  then **Open** in the question. A double-click shows only OK, with no way to open it. If the
  question has no Open button, press OK, then use System Settings > Privacy & Security > **Open Anyway**.
- **From a terminal (any version):** `xattr -dr com.apple.quarantine /Applications/Cutroom.app`
  takes away the "downloaded from the internet" mark, so macOS does not ask.

You need to do this once per version. When releases are signed and notarized, this step goes away.

## Linux

Two kinds of file, for `x64` (amd64) and `arm64` (aarch64) computers:

- **`.deb` (Ubuntu, Debian, Mint, Pop!_OS):** `sudo apt install ./Cutroom-<version>-linux-amd64.deb`
  (the file name of the one you downloaded). It installs Cutroom in `/opt/Cutroom`, puts `cutroom`
  on your PATH, adds it to the app menu and opens `.cutroom` and `.cutroom-template` files with it.
  It also sets up Chromium's sandbox, which Cutroom always runs in: it makes the sandbox helper
  (`/opt/Cutroom/chrome-sandbox`) belong to root with mode 4755, and on Ubuntu 23.10 and later it
  installs an AppArmor profile (`/etc/apparmor.d/cutroom`) that lets Cutroom use user namespaces,
  which those versions refuse to apps by default. Removing the package removes both.
- **AppImage (any distribution):** `chmod +x Cutroom-<version>-x86_64.AppImage`, then run it. Two
  things it may need:
  - **FUSE 2**, which AppImages mount themselves with: on Ubuntu 24.04
    `sudo apt install libfuse2t64` (22.04: `libfuse2`). Without it, start it with
    `./Cutroom-<version>-x86_64.AppImage --appimage-extract-and-run`.
  - **On Ubuntu 23.10 and later, an AppArmor profile**, because an AppImage cannot set up
    Chromium's sandbox itself. Without it Cutroom stops at start with a message about the sandbox.
    Download `cutroom-appimage.apparmor` from the same release and run, once:

    ```sh
    sudo cp cutroom-appimage.apparmor /etc/apparmor.d/cutroom-appimage
    sudo apparmor_parser --replace /etc/apparmor.d/cutroom-appimage
    ```

    Keep the AppImage's file name starting with `Cutroom` (the profile matches the folder the
    AppImage mounts, which is named after the file's first six letters) and leave `TMPDIR` unset
    (the folder is made in `/tmp`).

  **Running without the sandbox.** Cutroom refuses to start with `--no-sandbox`, and so with the
  AppImage's own launcher, which adds that switch by itself where the sandbox cannot start. You
  can override this with the environment variable `CUTROOM_NO_SANDBOX=1`, but think twice: it turns
  Chromium's sandbox off for everything Cutroom shows and reads, including web pages, previews and
  media files, so a bug in Chromium or in a file decoder that a crafted file triggers would run
  with all your account's rights instead of being contained. If you cannot install the profile,
  use the `.deb`.

## Windows

Windows builds are made but **not tested yet**. Run `Cutroom-<version>-win-x64.exe`. The installer
is not signed, so Windows SmartScreen may say "Windows protected your PC": press **More info**,
then **Run anyway**.

## What Cutroom downloads at first start

Nothing you need to do: Cutroom gets some of its own tools in the background the first time it
opens, each from a fixed address and checked against a fixed SHA-256 before it is used.

- **macOS:** none for the editor (ffmpeg, the speech-to-text command and the Apple helper are
  inside the app). The speech-to-text model (about 490 or 570 MB, by the model you pick in Settings).
- **Linux and Windows:** Cutroom's ffmpeg (about 60 MB on Linux, 200 MB on Windows), the
  speech-to-text command (a few MB) and model.
- Remove background downloads its model (55 MB) the first time you use it.

## Licences and source

Cutroom's own code is open source under the Apache License 2.0. The source of each version is
its `v<version>` tag at <https://github.com/GOATsann/cutroom>.

Cutroom ships or downloads third-party parts under their own licences. They are listed in the
`LICENSES` folder and the `NOTICE` file, in the repository and inside the app
(`Cutroom.app/Contents/Resources/LICENSES` on macOS, `resources/LICENSES` on Linux and Windows).

- **ffmpeg in the macOS app.** The macOS app contains ffmpeg and ffprobe built with x264 and
  x265, under the GNU GPL, version 3 or later. Their source is the file
  `sources-mac-tools.tar.gz` of the tools release that the app was built from. Each release's
  notes link to it under "Licences and source", and `build/tools.json` in the repository names
  that tools release. The build script is `scripts/build-ffmpeg-mac.sh`. The licence texts are in
  `Cutroom.app/Contents/Resources/ffmpeg/licenses`.
- **ffmpeg on Linux and Windows.** The packages contain no ffmpeg. Cutroom downloads a pinned GPL
  build from the FFmpeg-Builds project at first start. [LICENSES/native-tools.md](../LICENSES/native-tools.md)
  names the build and where its sources are.
- **Remotion.** Animation clips use Remotion, which is source-available under its own licence and
  is not covered by the Apache License. If you use Cutroom at work or in an organization, check
  Remotion's terms: <https://www.remotion.dev/docs/license>.

What Cutroom sends and downloads is listed in [PRIVACY.md](PRIVACY.md).
