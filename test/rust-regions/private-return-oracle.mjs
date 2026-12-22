// SPDX-License-Identifier: GPL-2.0-or-later
// Synthetic callers only. The public callee remains addressable by all
// other sites. The private body has no entry or invalidation identity.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {instrumentSites} from '../gpr-traffic/emit.js';
import {readWords} from './direct-oracle.mjs';
import {BatchPipeline} from './pipeline.js';
import {loadPrivateAssembler} from './private-assembler.mjs';
import {privateReturnBuilder} from './private-return.js';
import {markReturn} from './return-live.js';

const uri = new URL('../../compiler/target/wasm32-unknown-unknown/release/examples/private_return.wasm',import.meta.url);

export async function checkPrivateReturn({core,census,source,owner,storeJob,translate,asm,caller,bigEndian,snapshot,
    local,leaf,unused,guarded,outer,middle,unwind,exit,run,replay,worker,assemble,assembleRegion}) {
  const m = core.module;
  const link = await loadPrivateAssembler(readFileSync(new URL('src/aot-region-module.js',source),'utf8'));
  const build = privateReturnBuilder(new WebAssembly.Module(readFileSync(uri)),census);
  const trap = exit+512;
  const wrapper = await translate(caller(trap,guarded),{entry:trap});
  const fp = exit+640, fpCaller = fp+64;
  const fpJob = await translate([0xc0250000,asm.blr()],{entry:fp}); // lfs f1,0(r5)
  const toFp = await translate(caller(fpCaller,fp),{entry:fpCaller});
  const addr = m._malloc(32) >>> 0;
  assert.ok(addr && !(addr%8));
  const counts = () => new BigUint64Array(m.HEAPU8.buffer,addr,4);
  let accepted = 0, fallback = 0, invalidations = 0, variants = 0;
  function compareStats(group,exercise,assembler) {
    return [false,true].map(enabled => {
      const at = m._DolphinWeb_RegionCallStats(1) >>> 0;
      try {
        assert.ok(at && !(at%4));
        if (!enabled) m._DolphinWeb_RegionCallStats(0);
        const chains = replay(group,exercise,{assembler});
        const stats = Array.from(new Uint32Array(m.HEAPU8.buffer,at,6));
        return {chains,stats};
      } finally {
        m._DolphinWeb_RegionCallStats(0);
      }
    });
  }
  function suite(jobs,pc,exercise,hits,misses) {
    const original = jobs.map(j => j.fragment);
    const pass = new BatchPipeline(worker);
    for (const input of [original,original.map(f => pass.lower(f))]) {
      const before = structuredClone(input);
      const unit = assembleRegion(input,{...assemble,fragmentEntries:true});
      const group = arm => [jobs.map((job,i) => ({...job,fragment:arm[i]}))];
      const reference = compareStats(group(input),exercise);
      for (const mode of ['copy','budget','marked']) {
        const result = build(input,pc,mode === 'copy' ? mode : 'budget');
        assert.ok(result,'Unrecognized '+mode+' call');
        const changed = result.fragments[result.caller];
        assert.equal(changed.relocs.filter(r => r.kind === 'privateCall').length,1);
        assert.deepEqual(changed.relocs.filter(r => r.kind === 'jump').map(r => r.targetPc),
          input[result.caller].relocs.filter(r => r.kind === 'jump').map(r => r.targetPc));
        counts().fill(0n);
        const fragments = mode === 'marked' ? markReturn(result,addr,instrumentSites) : result.fragments;
        const after = link.assembleRegion(fragments,{...assemble,fragmentEntries:true});
        assert.deepEqual(after.entries,unit.entries);
        assert.deepEqual(after.helpers,unit.helpers);
        assert.deepEqual([after.hintsDropped,after.hintsConflicting],[0,0]);
        assert.ok(WebAssembly.validate(after.bytes));
        assert.deepEqual(compareStats(group(fragments),exercise,link),reference);
        const expected = mode === 'marked' ? [2*(hits+misses),0,2*hits,2*misses] : [0,0,0,0];
        assert.deepEqual(Array.from(counts(),Number),expected);
        accepted += expected[2];
        fallback += expected[3];
        ++variants;
      }
      assert.deepEqual(input,before);
    }
  }
  try {
    const common = [owner(local),owner(leaf),owner(unused)];
    const pair = common.map(j => j.fragment);
    assert.equal(build([pair[0]],local,'budget'),null);
    assert.equal(build(pair,local+8,'budget'),null);
    assert.throws(() => build([...pair,pair[1]],local,'budget'));
    assert.throws(() => build(pair,local,'unknown'));
    const mutate = (f,kind) => ({...f,relocs:f.relocs.map(r => r.kind === kind ?
      {...r,targetPc:exit} : r)});
    for (const kind of ['jump','call'])
      assert.throws(() => build([mutate(pair[0],kind),pair[1]],local,'budget'));
    suite(common,local,() => {
      for (const budget of [5,6,0x7fffffff]) run(local,6,0,{budget});
      run(local,2,0,{budget:2});
      for (const budget of [3,4]) run(local,4,0,{budget});
      run(local+8,2,0);
      run(unused,6,0);
      // Invalidation marks the unit for verification at its next entry.
      const saved = readWords(core,leaf,1);
      core.load(leaf,bigEndian([asm.nop()]));
      core.invalidate(leaf,4);
      try {
        const state = new Uint32Array(248);
        state[37] = 0x2032;
        for (const entry of [local,local+8,leaf,unused]) {
          core.loadState(state,entry);
          core.setDowncount(12);
          const before = snapshot();
          assert.equal(core.dispatchRegion(),0);
          assert.deepEqual(snapshot(),before);
          assert.equal(core.regionCount(),0);
        }
        ++invalidations;
      } finally {
        core.load(leaf,bigEndian(saved));
      }
    },3,2);
    suite([owner(leaf),storeJob],storeJob.entry,() => {
      run(storeJob.entry,6,0,{memory:true});
    },1,0);
    suite([wrapper,owner(guarded),owner(leaf)],guarded,() => {
      run(guarded,4,0,{fp:false});
      run(guarded,6,0);
      run(trap,7,0,{fault:guarded+8});
    },3,0);
    suite([owner(outer),owner(middle),owner(unwind)],middle,() => {
      // mtlr in the callee controls the return. Low bits are ignored.
      run(outer,8,0,{target:outer+8});
      run(outer,8,0,{target:middle+11});
      run(outer,6,0,{target:exit});
      run(outer,8,0,{target:unwind,budget:8});
    },1,3);
    suite([toFp,fpJob],fpCaller,() => {
      run(fpCaller,6,0);
      run(fpCaller,3,0,{fault:fp});
    },1,1);
  } finally {
    assert.equal(core.regionCount(),0);
    m._free(addr);
  }
  return {variants,accepted,fallback,invalidations};
}
