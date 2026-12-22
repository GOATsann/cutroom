#!/bin/bash
# Build the whisper.cpp command (whisper-cli) a macOS release ships (resources/whisper).
#
# The same build Cutroom makes once on a Mac in development (src/main/stt/setup.ts, ensureBinary):
# release b5907's source archive (pinned by SHA-256, the pins in src/main/stt/assets.ts), static,
# Metal on with its shaders built in, no OpenMP, no BLAS, generic CPU code (GGML_NATIVE off), the
# system's clang. Then: it must link only /usr/lib and /System, and it must start.
#
# What it makes:  <OUT>/{whisper-cli,whisper.json,licenses/whisper.cpp-LICENSE}
#                 (whisper.json: { build, sha256, arch, minMacos })
# Usage: scripts/build-whisper-mac.sh <out folder>     (a few minutes; the build-tools workflow runs it)
set -euo pipefail

OUT=${1:?usage: build-whisper-mac.sh <out folder>}
BUILD=b5907
SRC_URL=https://github.com/ggml-org/whisper.cpp/archive/refs/tags/$BUILD.tar.gz
SRC_SHA=6896da37782405144d9c26160d51bac9eca265dfe6b15c744b25342aa46fd56b
export MACOSX_DEPLOYMENT_TARGET=${MACOSX_DEPLOYMENT_TARGET:-12.0}
WORK=${CUTROOM_WHISPER_WORK:-$(mktemp -d)}
JOBS=$(sysctl -n hw.ncpu)

mkdir -p "$WORK"
curl -fsSL --retry 3 --max-time 600 -o "$WORK/src.tar.gz" "$SRC_URL"
[ "$(shasum -a 256 "$WORK/src.tar.gz" | cut -d' ' -f1)" = "$SRC_SHA" ] || { echo "whisper.cpp $BUILD does not match its pinned SHA-256" >&2; exit 1; }
rm -rf "$WORK/src" && mkdir "$WORK/src" && tar -xzf "$WORK/src.tar.gz" -C "$WORK/src"
TOP=$WORK/src/whisper.cpp-$BUILD

cmake -S "$TOP" -B "$WORK/build" \
  -DCMAKE_BUILD_TYPE=Release \
  -DCMAKE_C_COMPILER=/usr/bin/clang \
  -DCMAKE_CXX_COMPILER=/usr/bin/clang++ \
  -DCMAKE_OSX_DEPLOYMENT_TARGET="$MACOSX_DEPLOYMENT_TARGET" \
  -DBUILD_SHARED_LIBS=OFF \
  -DGGML_NATIVE=OFF \
  -DGGML_OPENMP=OFF \
  -DGGML_METAL=ON \
  -DGGML_METAL_EMBED_LIBRARY=ON \
  -DGGML_BLAS=OFF \
  -DWHISPER_BUILD_TESTS=OFF \
  -DWHISPER_BUILD_SERVER=OFF \
  -DWHISPER_SDL2=OFF \
  -DWHISPER_CURL=OFF
cmake --build "$WORK/build" --config Release --target whisper-cli -j "$JOBS"

EXE=$WORK/build/bin/whisper-cli
[ -f "$EXE" ] || { echo "the build made no whisper-cli" >&2; exit 1; }
BAD=$(otool -L "$EXE" | tail -n +2 | awk '{print $1}' | grep -v -E '^(/usr/lib/|/System/)' || true)
[ -z "$BAD" ] || { echo "whisper-cli links libraries outside the system: $BAD" >&2; exit 1; }
# It starts (no model: it prints its usage).
"$EXE" --help > /dev/null 2>&1 || "$EXE" -h > /dev/null 2>&1 || { echo "whisper-cli does not start" >&2; exit 1; }

rm -rf "$OUT" && mkdir -p "$OUT"
cp "$EXE" "$OUT/whisper-cli"
chmod 755 "$OUT/whisper-cli"
# The license goes with the program: whisper.cpp's MIT text, which also covers the ggml code in it
# (LICENSES/native-tools.md).
[ -f "$TOP/LICENSE" ] || { echo "whisper.cpp $BUILD has no LICENSE file" >&2; exit 1; }
mkdir "$OUT/licenses"
cp "$TOP/LICENSE" "$OUT/licenses/whisper.cpp-LICENSE"
printf '{"build":"%s","sha256":"%s","arch":"%s","minMacos":"%s"}\n' "$BUILD" "$(shasum -a 256 "$OUT/whisper-cli" | cut -d' ' -f1)" "$(uname -m)" "$MACOSX_DEPLOYMENT_TARGET" > "$OUT/whisper.json"
echo "Done: $OUT/whisper-cli"
