#!/bin/bash
# Build Cutroom's own ffmpeg for macOS (Apple Silicon or Intel), with libplacebo.
#
# Why a build: no official macOS ffmpeg has libplacebo (Homebrew's ffmpeg, the jellyfin and BtbN
# builds do not), and Cutroom's HDR to SDR tone map is libplacebo's. libplacebo
# draws with Vulkan; on macOS that is MoltenVK (Vulkan on Metal), loaded from the folder of the
# ffmpeg command itself, so nothing is installed system-wide and no environment is needed.
#
# What it makes:  <OUT>/{ffmpeg,ffprobe,libMoltenVK.dylib,build.json}, and in release mode
#                 <OUT>/licenses/ and the sources archive's folder <WORK>/sources/ (the pinned
#                 sources, this script and MODIFICATIONS.txt, which lists the two source changes
#                 made below; keep that list in step with the sed lines).
# Cutroom finds it there (src/main/ffmpegBundle.ts). Every source is pinned by version and SHA-256
# (or, for git sources, by commit).
#
# Two modes:
# - Development (no argument): x264, x265, zimg and the Vulkan headers come from Homebrew (their
#   dylibs), so the command runs on this Mac only. OUT defaults to ~/.cutroom/ffmpeg/<BUILD>.
#   Needs: Xcode Command Line Tools, and from Homebrew: cmake meson ninja pkgconf x264 x265 zimg vulkan-headers
# - Release (--release; the build-tools workflow runs it): x264, x265 (8, 10 and 12 bit in one
#   library) and zimg are built statically from pinned sources, the Vulkan headers come from their
#   pinned tag, everything targets macOS MACOSX_DEPLOYMENT_TARGET (12.0), and the result must link
#   nothing outside /usr/lib and /System (otool -L), so it runs on any Mac of its architecture.
#   Needs: Xcode Command Line Tools, and from Homebrew (build-time only): cmake meson ninja pkgconf
#   nasm autoconf automake libtool
#
# Usage: scripts/build-ffmpeg-mac.sh [--release]   (about 10 minutes, 25 in release mode; half the cores)
# Environment: CUTROOM_FFMPEG_OUT (output folder), CUTROOM_FFMPEG_WORK (cache and work folder).
set -euo pipefail

RELEASE=0
[ "${1:-}" = "--release" ] && RELEASE=1

BUILD=mac-9.1-placebo7.387-1
FFMPEG_VERSION=9.1
FFMPEG_SHA=1a4d394ae63d190a526cd052eb4415c156b5c5e2df37efab41a7de0b8fde2433
MOLTENVK_VERSION=v1.4.2
MOLTENVK_SHA=f95765a6229cb7b915990a2890ce12ebe36a730b021545d3d52ae69ce4c4024e
GLSLANG_VERSION=16.7.0
GLSLANG_SHA=68b6beb0d4575fdac61b0530a46a427993543124f751fd08954048b4bf6ec04e
PLACEBO_TAG=v7.387.0
PLACEBO_COMMIT=275f7dea27924cdd34ab2e6c20e448b6bc4fab65
# Release mode only (the versions the development build linked from Homebrew).
X264_COMMIT=b35605ace3ddf7c1a5d67a2eb553f034aef41d55   # x264 "stable", r3222
X265_VERSION=4.3
X265_SHA=83c53e4c8bbb8f1e33ed59e10a7d621d1d7801ca853910c3eb41f038b8ffb121
ZIMG_VERSION=3.0.6
ZIMG_SHA=be89390f13a5c9b2388ce0f44a5e89364a20c1c57ce46d382b1fcc3967057577
VULKAN_HEADERS_VERSION=1.4.363.0
VULKAN_HEADERS_SHA=4a078be12bef21cfebc09d878b77a63cff9d68f899254a0b00d0e37ef73e7f7e

BREW=${HOMEBREW_PREFIX:-$(brew --prefix)}
if [ "$RELEASE" = 1 ]; then
  WORK=${CUTROOM_FFMPEG_WORK:-$HOME/Library/Caches/cutroom-ffmpeg-release}
  OUT=${CUTROOM_FFMPEG_OUT:-$WORK/out/$BUILD}
  export MACOSX_DEPLOYMENT_TARGET=${MACOSX_DEPLOYMENT_TARGET:-12.0}
else
  WORK=${CUTROOM_FFMPEG_WORK:-$HOME/Library/Caches/cutroom-ffmpeg-build}
  OUT=${CUTROOM_FFMPEG_OUT:-$HOME/.cutroom/ffmpeg/$BUILD}
fi
PREFIX=$WORK/prefix
JOBS=$(( $(sysctl -n hw.ncpu) / 2 )); [ "$JOBS" -ge 1 ] || JOBS=1
mkdir -p "$WORK/dl" "$PREFIX"
export PATH="$BREW/bin:/usr/bin:/bin:/usr/sbin:/sbin"

fetch() { # url file sha256
  if [ ! -f "$WORK/dl/$2" ] || [ "$(shasum -a 256 "$WORK/dl/$2" | cut -d' ' -f1)" != "$3" ]; then
    curl -fsSL --retry 3 --max-time 900 -o "$WORK/dl/$2" "$1"
  fi
  [ "$(shasum -a 256 "$WORK/dl/$2" | cut -d' ' -f1)" = "$3" ] || { echo "$2 does not match its pinned SHA-256" >&2; exit 1; }
}

echo "== sources"
fetch "https://ffmpeg.org/releases/ffmpeg-$FFMPEG_VERSION.tar.xz" "ffmpeg-$FFMPEG_VERSION.tar.xz" "$FFMPEG_SHA"
fetch "https://github.com/KhronosGroup/MoltenVK/releases/download/$MOLTENVK_VERSION/MoltenVK-macos.tar" "MoltenVK-macos.tar" "$MOLTENVK_SHA"
fetch "https://github.com/KhronosGroup/glslang/archive/refs/tags/$GLSLANG_VERSION.tar.gz" "glslang-$GLSLANG_VERSION.tar.gz" "$GLSLANG_SHA"

if [ "$RELEASE" = 1 ]; then
  fetch "https://github.com/Multicorewareinc/x265/releases/download/$X265_VERSION/x265_$X265_VERSION.tar.gz" "x265_$X265_VERSION.tar.gz" "$X265_SHA"
  fetch "https://github.com/sekrit-twc/zimg/archive/refs/tags/release-$ZIMG_VERSION.tar.gz" "zimg-$ZIMG_VERSION.tar.gz" "$ZIMG_SHA"
  fetch "https://github.com/KhronosGroup/Vulkan-Headers/archive/refs/tags/vulkan-sdk-$VULKAN_HEADERS_VERSION.tar.gz" "vulkan-headers-$VULKAN_HEADERS_VERSION.tar.gz" "$VULKAN_HEADERS_SHA"
  # pkg-config sees only what this script built: nothing from Homebrew or the system is linked by accident.
  export PKG_CONFIG_LIBDIR="$PREFIX/lib/pkgconfig"
  unset PKG_CONFIG_PATH
  VKH=$WORK/vulkan-headers
  if [ ! -f "$VKH/registry/vk.xml" ]; then
    rm -rf "$VKH" && mkdir "$VKH" && tar -xzf "$WORK/dl/vulkan-headers-$VULKAN_HEADERS_VERSION.tar.gz" -C "$VKH" --strip-components 1
  fi
  VK_REGISTRY=$VKH/registry/vk.xml

  echo "== x264 (static, pinned commit)"
  if [ ! -f "$PREFIX/lib/libx264.a" ]; then
    rm -rf "$WORK/x264"
    git -c advice.detachedHead=false clone -q https://code.videolan.org/videolan/x264.git "$WORK/x264"
    git -C "$WORK/x264" -c advice.detachedHead=false checkout -q "$X264_COMMIT"
    [ "$(git -C "$WORK/x264" rev-parse HEAD)" = "$X264_COMMIT" ] || { echo "x264 is not the pinned commit" >&2; exit 1; }
    (
      cd "$WORK/x264"
      ./configure --prefix="$PREFIX" --enable-static --disable-cli --enable-pic --disable-lavf --disable-swscale --disable-ffms --disable-gpac --disable-lsmash \
        --extra-cflags="-mmacosx-version-min=$MACOSX_DEPLOYMENT_TARGET" --extra-ldflags="-mmacosx-version-min=$MACOSX_DEPLOYMENT_TARGET" > "$WORK/x264.log" 2>&1
      nice -n 10 make -j "$JOBS" >> "$WORK/x264.log" 2>&1
      make install >> "$WORK/x264.log" 2>&1
    )
  fi

  echo "== x265 $X265_VERSION (static, 8, 10 and 12 bit in one library)"
  if [ ! -f "$PREFIX/lib/libx265.a" ]; then
    rm -rf "$WORK/x265" && mkdir "$WORK/x265" && tar -xzf "$WORK/dl/x265_$X265_VERSION.tar.gz" -C "$WORK/x265" --strip-components 1
    SRC=$WORK/x265/source
    HIGH="-DHIGH_BIT_DEPTH=ON -DEXPORT_C_API=OFF -DENABLE_SHARED=OFF -DENABLE_CLI=OFF -DCMAKE_BUILD_TYPE=Release -DCMAKE_OSX_DEPLOYMENT_TARGET=$MACOSX_DEPLOYMENT_TARGET"
    # shellcheck disable=SC2086
    cmake -S "$SRC" -B "$WORK/x265/10bit" -G Ninja -DENABLE_HDR10_PLUS=ON $HIGH > "$WORK/x265.log" 2>&1
    nice -n 10 cmake --build "$WORK/x265/10bit" -j "$JOBS" >> "$WORK/x265.log" 2>&1
    # shellcheck disable=SC2086
    cmake -S "$SRC" -B "$WORK/x265/12bit" -G Ninja -DMAIN12=ON $HIGH >> "$WORK/x265.log" 2>&1
    nice -n 10 cmake --build "$WORK/x265/12bit" -j "$JOBS" >> "$WORK/x265.log" 2>&1
    mkdir -p "$WORK/x265/8bit"
    cp "$WORK/x265/10bit/libx265.a" "$WORK/x265/8bit/libx265_main10.a"
    cp "$WORK/x265/12bit/libx265.a" "$WORK/x265/8bit/libx265_main12.a"
    cmake -S "$SRC" -B "$WORK/x265/8bit" -G Ninja -DCMAKE_BUILD_TYPE=Release -DCMAKE_INSTALL_PREFIX="$PREFIX" -DCMAKE_OSX_DEPLOYMENT_TARGET="$MACOSX_DEPLOYMENT_TARGET" \
      -DENABLE_SHARED=OFF -DENABLE_CLI=OFF -DLINKED_10BIT=ON -DLINKED_12BIT=ON -DEXTRA_LINK_FLAGS=-L. "-DEXTRA_LIB=x265_main10.a;x265_main12.a" >> "$WORK/x265.log" 2>&1
    nice -n 10 cmake --build "$WORK/x265/8bit" -j "$JOBS" >> "$WORK/x265.log" 2>&1
    # Headers, x265.pc and the 8-bit library first; then the library is replaced by all three in one.
    cmake --install "$WORK/x265/8bit" >> "$WORK/x265.log" 2>&1
    /usr/bin/libtool -static -o "$WORK/x265/libx265-all.a" "$WORK/x265/8bit/libx265.a" "$WORK/x265/8bit/libx265_main10.a" "$WORK/x265/8bit/libx265_main12.a"
    cp "$WORK/x265/libx265-all.a" "$PREFIX/lib/libx265.a"
    rm -f "$PREFIX"/lib/libx265*.dylib
    # The static library needs the C++ runtime (ffmpeg's configure links it with pkg-config --static).
    grep -q 'c++' "$PREFIX/lib/pkgconfig/x265.pc" || /usr/bin/sed -i '' 's|^Libs.private:\(.*\)$|Libs.private:\1 -lc++|' "$PREFIX/lib/pkgconfig/x265.pc"
  fi

  echo "== zimg $ZIMG_VERSION (static)"
  if [ ! -f "$PREFIX/lib/libzimg.a" ]; then
    rm -rf "$WORK/zimg" && mkdir "$WORK/zimg" && tar -xzf "$WORK/dl/zimg-$ZIMG_VERSION.tar.gz" -C "$WORK/zimg" --strip-components 1
    (
      cd "$WORK/zimg"
      ./autogen.sh > "$WORK/zimg.log" 2>&1
      ./configure --prefix="$PREFIX" --enable-static --disable-shared CFLAGS="-mmacosx-version-min=$MACOSX_DEPLOYMENT_TARGET" CXXFLAGS="-mmacosx-version-min=$MACOSX_DEPLOYMENT_TARGET" >> "$WORK/zimg.log" 2>&1
      nice -n 10 make -j "$JOBS" >> "$WORK/zimg.log" 2>&1
      make install >> "$WORK/zimg.log" 2>&1
    )
    rm -f "$PREFIX"/lib/libzimg*.dylib
  fi
else
  export PKG_CONFIG_PATH="$PREFIX/lib/pkgconfig:$BREW/opt/x264/lib/pkgconfig:$BREW/opt/x265/lib/pkgconfig:$BREW/opt/zimg/lib/pkgconfig"
  VKH=$BREW/opt/vulkan-headers
  VK_REGISTRY=$VKH/share/vulkan/registry/vk.xml
fi

echo "== glslang (libplacebo's shader compiler; static, no optimizer)"
if [ ! -f "$PREFIX/lib/libglslang.a" ]; then
  rm -rf "$WORK/glslang" && mkdir "$WORK/glslang" && tar -xzf "$WORK/dl/glslang-$GLSLANG_VERSION.tar.gz" -C "$WORK/glslang" --strip-components 1
  cmake -S "$WORK/glslang" -B "$WORK/glslang/build" -G Ninja -DCMAKE_BUILD_TYPE=Release -DCMAKE_INSTALL_PREFIX="$PREFIX" \
    ${MACOSX_DEPLOYMENT_TARGET:+-DCMAKE_OSX_DEPLOYMENT_TARGET=$MACOSX_DEPLOYMENT_TARGET} \
    -DBUILD_SHARED_LIBS=OFF -DENABLE_OPT=OFF -DGLSLANG_TESTS=OFF -DENABLE_GLSLANG_BINARIES=OFF -DBUILD_EXTERNAL=OFF -DENABLE_HLSL=ON > "$WORK/glslang.log" 2>&1
  nice -n 10 cmake --build "$WORK/glslang/build" -j "$JOBS" >> "$WORK/glslang.log" 2>&1
  cmake --install "$WORK/glslang/build" >> "$WORK/glslang.log" 2>&1
fi

echo "== libplacebo $PLACEBO_TAG (static, Vulkan only)"
if [ ! -f "$PREFIX/lib/libplacebo.a" ]; then
  rm -rf "$WORK/libplacebo"
  git -c advice.detachedHead=false clone -q --depth 1 --branch "$PLACEBO_TAG" --recursive --shallow-submodules https://code.videolan.org/videolan/libplacebo.git "$WORK/libplacebo"
  [ "$(git -C "$WORK/libplacebo" rev-parse HEAD)" = "$PLACEBO_COMMIT" ] || { echo "libplacebo is not the pinned commit" >&2; exit 1; }
  # libplacebo looks for the static glslang libraries only where the compiler does: name our prefix.
  /usr/bin/sed -i '' "s|cxx.find_library('glslang', required: required, static: static)|cxx.find_library('glslang', required: required, static: static, dirs: vulkan_lib_dirs)|" "$WORK/libplacebo/src/glsl/meson.build"
  grep -q "find_library('glslang', required: required, static: static, dirs: vulkan_lib_dirs)" "$WORK/libplacebo/src/glsl/meson.build" || { echo "could not patch libplacebo's glslang lookup" >&2; exit 1; }
  CPATH="$PREFIX/include:$VKH/include" LIBRARY_PATH="$PREFIX/lib" meson setup "$WORK/libplacebo/build" "$WORK/libplacebo" \
    --prefix "$PREFIX" --libdir lib --buildtype release --default-library static \
    -Dprefer_static=true -Dvulkan-sdk="$PREFIX" -Dvulkan=enabled -Dvk-proc-addr=disabled -Dvulkan-registry="$VK_REGISTRY" \
    -Dglslang=enabled -Dshaderc=disabled -Dopengl=disabled -Dd3d11=disabled -Dlcms=disabled -Dlibdovi=disabled \
    -Dxxhash=disabled -Dunwind=disabled -Ddemos=false -Dtests=false -Dbench=false -Dfuzz=false > "$WORK/libplacebo.log" 2>&1
  CPATH="$PREFIX/include:$VKH/include" LIBRARY_PATH="$PREFIX/lib" nice -n 10 meson compile -C "$WORK/libplacebo/build" -j "$JOBS" >> "$WORK/libplacebo.log" 2>&1
  meson install -C "$WORK/libplacebo/build" >> "$WORK/libplacebo.log" 2>&1
fi

echo "== ffmpeg $FFMPEG_VERSION"
rm -rf "$WORK/ffmpeg" && mkdir "$WORK/ffmpeg" && tar -xf "$WORK/dl/ffmpeg-$FFMPEG_VERSION.tar.xz" -C "$WORK/ffmpeg" --strip-components 1
# MoltenVK is loaded from the command's own folder first (ffmpeg's list has only bare names, which
# the system looks for in /usr/local/lib and the current folder).
/usr/bin/sed -i '' 's|^\( *\)"libvulkan.dylib",|\1"@executable_path/libMoltenVK.dylib",\n\1"libvulkan.dylib",|' "$WORK/ffmpeg/libavutil/hwcontext_vulkan.c"
grep -q '@executable_path/libMoltenVK.dylib' "$WORK/ffmpeg/libavutil/hwcontext_vulkan.c" || { echo "could not patch the Vulkan library name" >&2; exit 1; }
MINVER=""
[ "$RELEASE" = 1 ] && MINVER="-mmacosx-version-min=$MACOSX_DEPLOYMENT_TARGET"
(
  cd "$WORK/ffmpeg"
  ./configure --prefix="$PREFIX" --enable-gpl --enable-version3 --disable-doc --disable-ffplay --disable-debug \
    --disable-sdl2 --disable-xlib --disable-libxcb --disable-autodetect \
    --enable-videotoolbox --enable-audiotoolbox --enable-zlib --disable-iconv \
    --enable-libx264 --enable-libx265 --enable-libzimg --enable-vulkan --enable-libplacebo \
    --pkg-config-flags=--static --extra-cflags="-I$VKH/include $MINVER" --extra-ldflags="-L$PREFIX/lib $MINVER" --extra-libs="-lglslang-default-resource-limits -lc++" --extra-version=cutroom > "$WORK/ffmpeg.log" 2>&1
  nice -n 10 make -j "$JOBS" ffmpeg ffprobe >> "$WORK/ffmpeg.log" 2>&1
)

echo "== install to $OUT"
rm -rf "$WORK/moltenvk" && mkdir "$WORK/moltenvk" && tar -xf "$WORK/dl/MoltenVK-macos.tar" -C "$WORK/moltenvk"
DYLIB=$(find "$WORK/moltenvk" -path '*dylib/macOS/libMoltenVK.dylib' | head -1)
[ -n "$DYLIB" ] || { echo "MoltenVK-macos.tar has no macOS dylib" >&2; exit 1; }
rm -rf "$OUT.new" && mkdir -p "$OUT.new"
cp "$WORK/ffmpeg/ffmpeg" "$WORK/ffmpeg/ffprobe" "$DYLIB" "$OUT.new/"
chmod 700 "$OUT.new" "$OUT.new/ffmpeg" "$OUT.new/ffprobe" "$OUT.new/libMoltenVK.dylib"

if [ "$RELEASE" = 1 ]; then
  # Self-contained: every library the three files link is the system's.
  for f in ffmpeg ffprobe libMoltenVK.dylib; do
    BAD=$(otool -L "$OUT.new/$f" | tail -n +2 | awk '{print $1}' | grep -v -E '^(/usr/lib/|/System/)' | grep -v -E '^@rpath/libMoltenVK|libMoltenVK.dylib$' || true)
    [ -z "$BAD" ] || { echo "$f links libraries outside the system: $BAD" >&2; exit 1; }
  done
  # The licenses go with the programs (LICENSES/native-tools.md lists them).
  mkdir "$OUT.new/licenses"
  cp "$WORK/ffmpeg/LICENSE.md" "$OUT.new/licenses/ffmpeg-LICENSE.md"
  cp "$WORK/ffmpeg/COPYING.GPLv3" "$OUT.new/licenses/ffmpeg-COPYING.GPLv3"
  cp "$WORK/ffmpeg/COPYING.LGPLv2.1" "$OUT.new/licenses/ffmpeg-COPYING.LGPLv2.1"
  cp "$WORK/x264/COPYING" "$OUT.new/licenses/x264-COPYING"
  cp "$WORK/x265/COPYING" "$OUT.new/licenses/x265-COPYING"
  cp "$WORK/libplacebo/LICENSE" "$OUT.new/licenses/libplacebo-LICENSE"
  cp "$WORK/glslang/LICENSE.txt" "$OUT.new/licenses/glslang-LICENSE.txt"
  cp "$WORK/zimg/COPYING" "$OUT.new/licenses/zimg-COPYING"
  MVK_LICENSE=$(find "$WORK/moltenvk" -maxdepth 3 -name 'LICENSE*' | head -1)
  if [ -n "$MVK_LICENSE" ]; then cp "$MVK_LICENSE" "$OUT.new/licenses/MoltenVK-LICENSE"; else echo "MoltenVK is under the Apache License 2.0: https://github.com/KhronosGroup/MoltenVK/blob/$MOLTENVK_VERSION/LICENSE" > "$OUT.new/licenses/MoltenVK-LICENSE"; fi
  # The exact sources, for the tools release (GPL): the pinned archives and the two git checkouts,
  # with this script (it holds the configure options and the changes) and a note of the changes.
  rm -rf "$WORK/sources" && mkdir -p "$WORK/sources"
  cp "$WORK"/dl/*.tar* "$WORK/sources/"
  git -C "$WORK/x264" archive --format=tar.gz --prefix=x264/ -o "$WORK/sources/x264-$X264_COMMIT.tar.gz" HEAD
  tar -czf "$WORK/sources/libplacebo-$PLACEBO_TAG.tar.gz" -C "$WORK" --exclude build --exclude .git libplacebo
  cp "$0" "$WORK/sources/build-ffmpeg-mac.sh"
  cat > "$WORK/sources/MODIFICATIONS.txt" <<NOTES
Changes made to the sources of Cutroom's ffmpeg for macOS
Build $BUILD, built on $(date -u +%Y-%m-%d) by build-ffmpeg-mac.sh (in this folder).

The ffmpeg and ffprobe programs in this build are modified versions of FFmpeg $FFMPEG_VERSION.
They were built from the source archives in this folder with two changes, both made by the
build script with sed before compiling:

1. FFmpeg $FFMPEG_VERSION, file libavutil/hwcontext_vulkan.c: the name
   "@executable_path/libMoltenVK.dylib" was added in front of "libvulkan.dylib" in the list of
   Vulkan library names, so that the MoltenVK library next to the ffmpeg program is loaded first.
   ffmpeg-$FFMPEG_VERSION.tar.xz in this folder is the unchanged upstream archive; the build
   script applies the change.

2. libplacebo $PLACEBO_TAG, file src/glsl/meson.build: "dirs: vulkan_lib_dirs" was added to the
   find_library call for glslang, so that the static glslang libraries are found in the build's
   own folder. libplacebo-$PLACEBO_TAG.tar.gz in this folder already contains this change.

x264, x265, zimg, glslang, the Vulkan headers and MoltenVK are unchanged.

The configure options are in build-ffmpeg-mac.sh, and "ffmpeg -buildconf" prints them.
Licenses: ffmpeg is under the GNU GPL, version 3 or later, as built here (with x264 and x265).
The license texts are in the licenses folder next to the ffmpeg program.
NOTES
  cp "$WORK/sources/MODIFICATIONS.txt" "$OUT.new/licenses/MODIFICATIONS.txt"
  CONF=$("$OUT.new/ffmpeg" -hide_banner -buildconf 2>&1)
  FILTERS=$("$OUT.new/ffmpeg" -hide_banner -filters 2>&1)
  grep -q -- '--enable-libplacebo' <<< "$CONF" || { echo "ffmpeg was built without libplacebo" >&2; exit 1; }
  grep -q ' libplacebo ' <<< "$FILTERS" || { echo "ffmpeg has no libplacebo filter" >&2; exit 1; }
fi
# Proof before it is kept: libplacebo draws one frame on this Mac's GPU. CI's virtual Macs may have
# no Metal device: there (CUTROOM_FFMPEG_NO_GPU=1) a failed proof is a warning, and the release
# checklist asks for the proof on a real Mac (docs/RELEASE.md).
if ! "$OUT.new/ffmpeg" -v error -nostdin -init_hw_device vulkan -f lavfi -i "color=c=gray:s=64x64:d=0.1" \
  -vf "libplacebo=tonemapping=hable:colorspace=bt709:color_primaries=bt709:color_trc=bt709:range=tv:format=yuv420p" -frames:v 1 -f null -; then
  if [ "${CUTROOM_FFMPEG_NO_GPU:-0}" = 1 ]; then
    echo "WARNING: libplacebo could not draw on this machine's GPU (no Metal device?). Check the build on a real Mac." >&2
  else
    echo "libplacebo could not draw a frame on this Mac's GPU" >&2; exit 1
  fi
fi
printf '{"build":"%s","release":%s,"arch":"%s","minMacos":"%s","ffmpeg":"%s","libplacebo":"%s","moltenvk":"%s","ffmpegSha256":"%s","ffprobeSha256":"%s","moltenvkSha256":"%s"}\n' \
  "$BUILD" "$([ "$RELEASE" = 1 ] && echo true || echo false)" "$(uname -m)" "${MACOSX_DEPLOYMENT_TARGET:-}" "$FFMPEG_VERSION" "$PLACEBO_TAG" "$MOLTENVK_VERSION" \
  "$(shasum -a 256 "$OUT.new/ffmpeg" | cut -d' ' -f1)" "$(shasum -a 256 "$OUT.new/ffprobe" | cut -d' ' -f1)" "$(shasum -a 256 "$OUT.new/libMoltenVK.dylib" | cut -d' ' -f1)" > "$OUT.new/build.json"
chmod 600 "$OUT.new/build.json"
rm -rf "$OUT" && mv "$OUT.new" "$OUT"
echo "Done: $OUT/ffmpeg"
