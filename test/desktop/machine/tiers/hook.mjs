// SPDX-License-Identifier: GPL-2.0-or-later
// Isolated Node 24 child. Resolve just these benchmark imports to local
// adapters. Never edit the benchmark or its build receipt.
import {registerHooks} from 'node:module';

const benchmark = new URL('../../../benchmark.mjs', import.meta.url).href;
const adapter = new URL('./adapter.mjs', import.meta.url).href;
const intercept = new Set(['./chromium.mjs', './guest-trace.mjs', './rust-regions/machine-sample.mjs']);

if (!process.connected || process.env.BENCH_MACHINE_DIR !== '' ||
    process.env.BENCH_RUST_REGIONS !== 'machine' || process.env.DEBUG !== 'pw:browser' ||
    process.env.DEBUG_FILE || process.env.BENCH_V8_TIERS)
  throw Error('Expected private diagnostic child');

registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL === benchmark && intercept.has(specifier))
      return {url:adapter, shortCircuit:true};
    return next(specifier, context);
  }
});
