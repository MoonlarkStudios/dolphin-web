#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-2.0-or-later
# Reconstruct the source at the player pin, leaving the maintainer tree alone.
set -euo pipefail
umask 077
if [[ $# != 4 ]]; then
  echo 'Usage: bash release/rebuild.sh ROMD_PIN KIT KIT_DIGEST NEW_DIRECTORY' >&2
  exit 2
fi
tools=$(cd -- "$(dirname -- "$0")" && pwd -P)
pin=$(realpath -e -- "$1")
kit=$(realpath -e -- "$2")
mkdir -- "$4"
out=$(realpath -e -- "$4")
python3 -B "$tools/source_kit.py" --pin "$pin" restore "$kit" "$out/integration" --digest "$3"

cd "$out/integration"
export DOLPHIN_SOURCE="$PWD/vendor/wasm-dolphin"
export JOBS="${JOBS:-6}" EMCC_CORES="${EMCC_CORES:-6}"
export CARGO_HOME="$out/cargo-home" CARGO_NET_OFFLINE=true
mkdir "$CARGO_HOME"
npm ci --ignore-scripts --no-audit --no-fund
# Restore already ran the port's source checks. Toolchain bootstrap and
# locked npm dependencies can still need a network on a clean machine.
(cd "$DOLPHIN_SOURCE" && npm run build:core:repro -- --no-sync --jobs "$JOBS")
for extension in js wasm; do
  name="dolphin-core-upstream.$extension"
  cmp "$DOLPHIN_SOURCE/build/repro/linux-x64/core/$name" "$DOLPHIN_SOURCE/cores/dolphin/$name"
done
node -e 'if (require(process.env.DOLPHIN_SOURCE +
  "/build/repro/linux-x64/dolphin-wasm/wasm-dolphin-configure.json").useVendoredCrates !== true)
  throw Error("Naga did not use the restored crates")'
npm run check:upstream
npm run build:emulatorjs
npm run inspect:libretro
npm run test:emulatorjs-build
graph=libretro-build/cmake/build.ninja
grep -q '^build dolphin_emulatorjs:' "$graph"
if grep -Eq '^build dolphin_(guest|browser|split)_' "$graph"; then
  echo 'Unexpected comparison targets in the production graph' >&2
  exit 1
fi
npm run bundle:emulatorjs -- "$out/player"
npm run archive:emulatorjs -- "$out/player" "$out"
python3 -B "$tools/source_kit.py" --pin "$pin" verify "$out"
