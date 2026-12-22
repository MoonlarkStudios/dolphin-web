// SPDX-License-Identifier: GPL-2.0-or-later
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {groupPlan} from '../../rust-regions/call-groups.js';

// Use the parent study's validation. Only the ordered entry addresses
// are needed in the isolated frame. Never publish the recipe with a build.
export function parentEntries(bytes) {
  try {
    const {owners,edges} = JSON.parse(bytes);
    const recipe = createHash('sha256').update(bytes).digest('hex');
    groupPlan({owners,edges,recipe},false,false,false,{triple:false});
    return owners.map(o => o.entries.slice());
  } catch {
    throw Error('Invalid parent comparison recipe');
  }
}

export function smokeEntries() {
  const path = process.env.BENCH_CALL_RECIPE;
  return path ? parentEntries(readFileSync(path)) : [];
}

// Smoke only. Replay each mounted worker request through the pinned
// synchronous compiler and assembler. No recompilation is permitted in
// performance or quality runs. Only counts leave the isolated iframe.
export function verifyAssembly({origin,identity,worker,owners = []}) {
  if (location.origin !== origin) return;
  const base = origin+'/dolphin/lab/'+identity+'/data/cores/dolphin-webgpu/';
  const path = base+'qualification/';
  const Native = window.Worker;
  let created = 0, sent = 0, compared = 0, bytes = 0, failed = false;
  let chain = Promise.resolve();

  // Address and ordered-entry coverage are necessary for this particular
  // binder. They cannot prove guest source identity or execution frequency.
  const hits = owners.map(entries => ({entries,primary:0,exact:0,group:0}));
  function screen(fragments,id) {
    for (const {entry,entries} of fragments) {
      const owner = hits.find(o => o.entries[0] === entry);
      if (!owner) continue;
      ++owner.primary;
      if (entries.length === owner.entries.length && entries.every((pc,i) => pc === owner.entries[i])) {
        ++owner.exact;
        owner.group = id;
      }
    }
  }

  function coverage() {
    if (!hits.length) return null;
    const exact = hits.filter(o => o.primary === 1 && o.exact === 1);
    return {owners:hits.length,found:hits.filter(o => o.primary).length,
      duplicate:hits.some(o => o.primary > 1),exact:exact.length,
      groups:new Set(exact.map(o => o.group)).size};
  }

  // The synchronous path uses the same module and options, with its own
  // private Wasm memory. A comparison failure cannot supply replacement code.
  async function reference({sha256,key,options}) {
    if (worker !== sha256) throw Error();
    const [{BatchPipeline},{attachQualification},{assembleRegion}] = await Promise.all([
      import(path+'pipeline.js'),import(path+'adapter.js'),import(base+'devices/aot-region-module.js')
    ]);
    const inline = {assemble:fragments => assembleRegion(fragments,options).bytes};
    await attachQualification({},inline,BatchPipeline,key,new AbortController().signal,sha256);
    return fragments => inline.assemble(fragments);
  }

  class Shadow extends Native {
    constructor(url,options) {
      super(url,options);
      if (new URL(url,location.href).href !== path+'assembly.js') return;
      if (++created !== 1) failed = true;
      let replay, pending;
      const send = this.postMessage.bind(this);
      this.postMessage = (message,...rest) => {
        try {
          if (!replay && message.id === 0) {
            replay = reference(structuredClone(message)).catch(() => { failed = true; });
          } else {
            if (pending || !replay || message.id !== ++sent) throw Error();
            pending = structuredClone(message.fragments);
            if (owners.length) screen(pending,message.id);
          }
        } catch { failed = true; }
        return send(message,...rest);
      };
      this.addEventListener('message',({data}) => {
        if (data.id === 0) return;
        const input = pending;
        pending = undefined;
        chain = chain.then(async () => {
          if (failed || !input || data.id !== compared+1 || !(data.bytes instanceof Uint8Array)) throw Error();
          const expected = (await replay)(input);
          if (expected.length !== data.bytes.length) throw Error();
          for (let i = 0; i < expected.length; ++i)
            if (expected[i] !== data.bytes[i]) throw Error();
          ++compared;
          bytes += expected.byteLength;
        }).catch(() => { failed = true; });
      });
    }
  }
  window.Worker = Shadow;
  window.finishDolphinComparison = async () => {
    await chain;
    if (window.Worker === Shadow) window.Worker = Native;
    delete window.finishDolphinComparison;
    return {matched:created === 1 && !failed && sent === compared && compared > 0,compared,bytes,coverage:coverage()};
  };
}
