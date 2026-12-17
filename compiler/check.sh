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
cargo build --locked --offline --release --target "$target" -p region-policy
node tests/region-policy.mjs
