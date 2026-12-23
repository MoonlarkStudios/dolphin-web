#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-2.0-or-later
set -euo pipefail
cd "$(dirname "$0")"

# The Node fixtures and both hosts consume the workspace's own outputs.
export CARGO_TARGET_DIR="$PWD/target"
target=wasm32-unknown-unknown
cargo fmt --all --check
cargo clippy --workspace --locked --offline --all-targets -- -D warnings
cargo clippy --workspace --locked --offline --target "$target" --lib --example workspace_probe -- -D warnings
cargo test --workspace --locked --offline
RUSTDOCFLAGS="-D warnings" cargo doc --workspace --no-deps --locked --offline
cargo build --locked --offline --release --target "$target" --example workspace_probe
node tests/wasm.mjs
cargo build --locked --offline --release --target "$target" -p region-policy -p region-worker -p paired-worker
# Even an unreachable panic site can retain an absolute build path.
sysroot=$(rustc --print sysroot)
for worker in region_worker paired_worker; do
  binary="$CARGO_TARGET_DIR/$target/release/$worker.wasm"
  if LC_ALL=C grep -aFq -e "$PWD" -e "$sysroot" "$binary"; then
    echo "Unexpected host path in $worker.wasm" >&2
    exit 1
  fi
done
node tests/region-policy.mjs
node tests/region-worker.mjs
node tests/paired-worker.mjs
node ../test/production-direct.mjs
node ../test/production-batch.mjs
