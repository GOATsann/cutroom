#!/bin/bash
# Build the Apple helper a macOS release ships (resources/sdrcopy): native/mac/cutroom-sdrcopy.swift
# compiled for arm64 and x86_64 and joined into one universal file, for macOS
# MACOSX_DEPLOYMENT_TARGET (12.0) and later. It must link only system libraries and frameworks, and
# answer `--version` as Cutroom expects. Its key (cutroom-sdrcopy.key) is the one
# src/main/appleCopy.ts gives the same source (appleHelperKey): "apple<APPLE_COPY_VERSION>-" and
# the first 16 hex digits of the source's SHA-256; preview copies are cached under it.
#
# What it makes:  <OUT>/{cutroom-sdrcopy,cutroom-sdrcopy.key}
# Usage: scripts/build-sdrcopy-mac.sh <out folder>
set -euo pipefail

OUT=${1:?usage: build-sdrcopy-mac.sh <out folder>}
ROOT=$(cd "$(dirname "$0")/.." && pwd)
SRC=$ROOT/native/mac/cutroom-sdrcopy.swift
MIN=${MACOSX_DEPLOYMENT_TARGET:-12.0}
VERSION=$(sed -n 's/^export const APPLE_COPY_VERSION = \([0-9][0-9]*\);$/\1/p' "$ROOT/src/main/appleCopy.ts")
[ -n "$VERSION" ] || { echo "APPLE_COPY_VERSION not found in src/main/appleCopy.ts" >&2; exit 1; }
SAYS=$(sed -n "s/^const HELPER_SAYS = '\(.*\)';$/\1/p" "$ROOT/src/main/appleCopy.ts")
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

xcrun swiftc -O -suppress-warnings -target "arm64-apple-macos$MIN" -o "$WORK/sdrcopy-arm64" "$SRC"
xcrun swiftc -O -suppress-warnings -target "x86_64-apple-macos$MIN" -o "$WORK/sdrcopy-x86_64" "$SRC"
rm -rf "$OUT" && mkdir -p "$OUT"
lipo -create -output "$OUT/cutroom-sdrcopy" "$WORK/sdrcopy-arm64" "$WORK/sdrcopy-x86_64"
chmod 755 "$OUT/cutroom-sdrcopy"
lipo "$OUT/cutroom-sdrcopy" -verify_arch arm64 x86_64

BAD=$(otool -L "$OUT/cutroom-sdrcopy" | grep -v ':$' | awk '{print $1}' | grep -v -E '^(/usr/lib/|/System/)' || true)
[ -z "$BAD" ] || { echo "cutroom-sdrcopy links libraries outside the system: $BAD" >&2; exit 1; }
[ "$("$OUT/cutroom-sdrcopy" --version)" = "$SAYS" ] || { echo "cutroom-sdrcopy does not answer --version with \"$SAYS\"" >&2; exit 1; }

printf 'apple%s-%s\n' "$VERSION" "$(shasum -a 256 "$SRC" | cut -c1-16)" > "$OUT/cutroom-sdrcopy.key"
echo "Done: $OUT/cutroom-sdrcopy ($(cat "$OUT/cutroom-sdrcopy.key"))"
