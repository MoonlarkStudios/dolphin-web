// SPDX-License-Identifier: GPL-2.0-or-later
// Private child of the synthetic oracle. No module or path on the CLI.
import {compilerBrowser} from './compiler-browser.mjs';

async function run({encoded, memory, state, entry, lr, budget, word, wordAt, cr, expected}) {
  if (!crossOriginIsolated) throw Error('Missing isolation');
  const unexpected = () => { throw Error('Unexpected call helper'); };
  const env = {memory:new WebAssembly.Memory(memory), table:new WebAssembly.Table({element:'anyfunc',initial:0}),
    read_u32:unexpected, region_chain:unexpected};
  const mod = new WebAssembly.Module(Uint8Array.from(atob(encoded), c => c.charCodeAt(0)));
  const invoke = new WebAssembly.Instance(mod,{env}).exports.fragments.get(0);
  const data = new DataView(env.memory.buffer);
  const set = (offset, value) => data.setUint32(state + offset, value, true);
  const get = offset => data.getUint32(state + offset, true);
  data.setUint32(wordAt, word, false);
  set(672, cr[0]);
  set(676, cr[1]);
  set(736, 0x2032);
  set(84128, expected.depth);
  const capped = expected.depth >= 64;
  let calls = 0;
  // JS calls the selected function directly. An outer Wasm driver could
  // inline it, obscuring the top-level decisions we are trying to measure.
  for (let batch = 0; batch < 8; ++batch) {
    for (let j = 0; j < 16384; ++j) {
      set(0, entry);
      set(4, 0);
      set(32, 0);
      set(36, 0);
      set(752, budget);
      set(864, 0);
      const status = invoke(state);
      ++calls;
      if (status !== expected.status || get(0) !== expected.pc || get(4) !== expected.pc ||
          get(32) !== expected.r3 || get(36) !== expected.r4 || get(752) !== expected.downcount ||
          get(864) !== lr || get(84128) !== expected.depth || get(84152) !== (capped ? calls : 0) ||
          data.getUint32(wordAt, false) !== word)
        throw Error('Unexpected synthetic call result');
    }
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  // Flush renderer stdout with single-function modules at index zero.
  for (let i = 0; i < 80; ++i) {
    const bytes = Uint8Array.of(0,97,115,109,1,0,0,0, 1,5,1,96,0,1,127, 3,2,1,0,
      7,5,1,1,102,0,0, 10,6,1,4,0,65,i,11);
    new WebAssembly.Instance(new WebAssembly.Module(bytes)).exports.f();
  }
  return {calls, caps:get(84152)};
}

if (!process.connected || process.argv.length !== 2) throw Error('Synthetic oracle child only');
const payload = await new Promise(resolve => process.once('message', resolve));
const flags = ['--trace-wasm-compilation-times','--trace-wasm-inlining'];
process.send(await compilerBrowser(flags, async page => {
  const origin = 'https://tier.invalid/';
  await page.route(origin, route => route.fulfill({body:'<!doctype html>',contentType:'text/html',
    headers:{'Cross-Origin-Opener-Policy':'same-origin','Cross-Origin-Embedder-Policy':'require-corp'}}));
  await page.goto(origin);
  return page.evaluate(run, payload);
}));
