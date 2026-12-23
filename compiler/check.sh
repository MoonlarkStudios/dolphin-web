#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-2.0-or-later
set -euo pipefail
cd "$(dirname "$0")"

# The Node fixtures and both hosts consume the workspace's own outputs.
export CARGO_TARGET_DIR="$PWD/target"
target=wasm32-unknown-unknown
cargo fmt --all --check
for features in default research; do
  flags=()
  if [[ $features == research ]]; then flags=(--all-features); fi
  cargo clippy --workspace --locked --offline --all-targets "${flags[@]}" -- -D warnings
  cargo clippy --workspace --locked --offline --target "$target" --all-targets "${flags[@]}" -- -D warnings
  cargo test --workspace --locked --offline "${flags[@]}"
  RUSTDOCFLAGS="-D warnings" cargo doc --workspace --no-deps --locked --offline "${flags[@]}"
done
cargo test --locked --offline -p wasm-emitter --example chain_stub
cargo test --locked --offline -p wasm-emitter --example gather_store
cargo test --locked --offline -p wasm-emitter --example dispatch_exit
cargo test --locked --offline -p region-worker --example region_census
cargo build --locked --offline --release --target "$target" --example workspace_probe
node tests/wasm.mjs
cargo build --locked --offline --release --target "$target" -p region-policy
node tests/region-policy.mjs
cargo build --locked --offline --release --target "$target" -p compiler-worker
cargo build --locked --offline --release --target "$target" --example analysis_worker
node tests/two-blocks.mjs
node tests/direct.mjs
node tests/analysis.mjs
node tests/guarded-load.mjs
cargo build --locked --offline --release --target "$target" --example paired_guard
cargo build --locked --offline --release --target "$target" --example word_return
cargo build --locked --offline --release --target "$target" --example register_save
cargo build --locked --offline --release --target "$target" --example register_run
cargo build --locked --offline --release --target "$target" --example call_region
cargo build --locked --offline --release --target "$target" --example chain_stub
cargo build --locked --offline --release --target "$target" --example gather_store
cargo build --locked --offline --release --target "$target" --example dispatch_exit
cargo build --locked --offline --release --target "$target" -p wasm-emitter --features research \
  --example dispatch_exit --target-dir target/research
node tests/chain-stub.mjs
node tests/gather-store.mjs
node tests/dispatch-exit.mjs
node tests/paired-guard.mjs
cargo build --locked --offline --release --target "$target" --example source_profile
cargo build --locked --offline --release --target "$target" --example word_spans
node tests/word-spans.mjs
cargo build --locked --offline --release --target "$target" --example scalar_spans
node tests/scalar-spans.mjs
cargo build --locked --offline --release --target "$target" --example scalar_prefix
node tests/scalar-prefix.mjs
cargo build --locked --offline --release --target "$target" -p wasm-emitter --features research \
  --example scalar_prefix --target-dir target/research
cargo build --locked --offline --release --target "$target" -p wasm-emitter --features research \
  --example private_return --example register_restore
node --test ../test/rust-regions/source-coverage.test.mjs ../test/rust-regions/source-snapshot.test.mjs
cargo build --locked --offline --release --target "$target" -p region-placement
cargo build --locked --offline --release --target "$target" -p region-worker
# Keep the research-only export and its extended publication separate
# from the ordinary worker and from the frozen controls.
cargo build --locked --offline --release --target "$target" -p region-worker --features research --target-dir target/research
cargo build --locked --offline --release --target "$target" --example region_census
cargo build --locked --offline --release --target "$target" -p paired-worker
node tests/paired-worker.mjs
node --test ../test/rust-regions/expressions.test.mjs
node --test ../test/rust-regions/lower.test.mjs
node --test ../test/rust-regions/batch-tests.mjs
node --test ../test/rust-regions/coverage.test.mjs
node --test ../test/gpr-traffic/instrument.test.mjs
