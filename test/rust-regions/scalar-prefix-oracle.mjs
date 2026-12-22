// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {readWords} from './direct-oracle.mjs';
import {scalarBinder} from './scalar-prefix.js';
import {readFileSync} from 'node:fs';
import {instrumentSites} from '../gpr-traffic/emit.js';
import {BatchPipeline} from './pipeline.js';

const load = (t,a,d) => ((48<<26) | (t<<21) | (a<<16) | (d&65535))>>>0;
const math = (xo,t,a,b) => ((59<<26) | (t<<21) | (a<<16) | (b<<(xo===25 ? 6 : 11)) | (xo<<1))>>>0;
const compare = (a,b) => ((63<<26) | (a<<16) | (b<<11))>>>0;


const scratch = 0x8010_0000;
const stateBytes = 4512;
const batchPath = new URL('../../compiler/target/wasm32-unknown-unknown/release/region_worker.wasm',import.meta.url);

function initial({msr = 0x2032, fpscr = 0x60000, so = false, a = scratch, b = scratch+4,
    values = [], bits = []}) {
  const state = new Uint32Array(248);
  state[3] = a;
  state[4] = b;
  state[32] = 0x2a058741;
  state[33] = so ? 0x80000000 : 0;
  state[36] = fpscr;
  state[37] = msr;
  for (let i=0;i<32;++i)
    state.set([0x22222200+i,0x7ff00001,0xbbbbcc00+i,0xc0240000],48+4*i);
  const ram = new DataView(state.buffer,176*4,256);
  for (let i=0;i<64;++i) ram.setFloat32(4*i,values[i] ?? i+1);
  for (const [index,word] of bits) ram.setUint32(4*index,word);
  return state;
}

// Record the actual state at the first original operation on refusal.
// End-of-block equality could otherwise hide a speculative write.
function instrument({fragment,hot,fallback,resume},ptr) {
  const constant = n => [65,128|(n&127),128|(n>>>7&127),128|(n>>>14&127),128|(n>>>21&127),(n>>28)&127];
  const init = [...constant(ptr+24),32,0,...constant(stateBytes),0xfc,10,0,0];
  const mark = (body,offset,i) => instrumentSites({...body,sites:[{offset,address:ptr+8*i}]},i===1 ? {init} : {});
  return mark(mark(mark(fragment,resume,2),fallback,1),hot,0);
}

export async function checkScalarPrefix({core,pc,asm,base,translate,claimEntries,identity,regionHash,
    cppRegion,snapshot,fprf,worker}) {
  const host = {identity,regionHash,readWords:(at,n) => readWords(core,at,n)};
  const lowering = new WebAssembly.Module(readFileSync(batchPath));
  const batch = new BatchPipeline(lowering);
  const ptr = core.module._malloc(24+stateBytes) >>> 0;
  assert.ok(ptr && ptr%8 === 0);
  const bytes = at => new Uint8Array(core.module.HEAPU8.buffer,at,stateBytes);
  const counters = () => new BigUint64Array(core.module.HEAPU8.buffer,ptr,3);
  const ram = new Uint8Array(core.ram().length);
  let programs = 0, cases = 0, hits = 0, misses = 0, gated = 0, refused = 0, composed = 0;
  async function prepare(prefix,{secondary = false,ordered = false} = {}) {
    const start = secondary ? pc+4 : pc;
    const words = [...(secondary ? [asm.b(pc,start)] : []),...prefix,compare(2,1)+Number(ordered)*64,
      asm.beq(start+4*(prefix.length+1),pc+2048)];
    const job = await translate(words);
    const [owner] = claimEntries([job.fragment]);
    const bind = scalarBinder(worker,host,start,lowering);
    const compile = bind(job,words);
    const result = compile?.(owner);
    const deferred = scalarBinder(worker,host,start,lowering,true)(job,words);
    const grouped = deferred?.(owner);
    if (fprf) {
      assert.equal(result,null);
      assert.equal(grouped,null);
      ++refused;
      return;
    }
    assert.ok(result,'Missing scalar prefix '+programs);
    const lowered = batch.lower(owner);
    const combined = compile(owner,lowered);
    const groupedBatch = deferred(owner,lowered);
    assert.ok(combined && grouped && groupedBatch);
    if (secondary) assert.equal(owner.entries.indexOf(start),1);
    if (!programs) {
      for (const damage of [
        f => { f.code[result.start-2] ^= 1; },
        f => { f.relocs.find(r => r.kind === 'import' && r.name === 'fp').name = 'interpret'; },
        f => { f.relocs.find(r => r.kind === 'heap').offset += 1; },
        f => { f.relocs.find(r => r.kind === 'heap').name = 'l1_base'; },
        f => { f.relocs = f.relocs.filter(r => r.kind !== 'heap'); }
      ]) {
        const changed = structuredClone(job);
        damage(changed.fragment);
        assert.equal(bind(changed,words)?.(changed.fragment) ?? null,null);
      }
      const wrong = {...lowered,code:lowered.code.slice()};
      wrong.code[combined.start-2] ^= 1;
      assert.equal(compile(owner,wrong),null);
      const changed = {...job,packet:job.packet.slice()};
      changed.packet[15]++;
      assert.equal(bind(changed,words)?.(owner) ?? null,null);
      const ram = core.ram(), index = pc-0x80000000+4*(words.length-1);
      ram[index] ^= 1;
      try {
        assert.equal(compile(owner),null);
        assert.equal(deferred(owner,lowered),null);
      } finally {
        ram[index] ^= 1;
      }
      assert.deepEqual(compile(owner),result);
    }
    if (owner !== lowered) ++composed;
    assert.deepEqual(combined.fragment.code.slice(combined.start,combined.fallback),
      result.fragment.code.slice(result.start,result.fallback));
    const handles = [owner,lowered].map(f => ({handle:cppRegion(f)}));
    for (const arm of [result,combined,grouped,groupedBatch]) {
      handles.push({handle:cppRegion(arm.fragment)},{handle:cppRegion(instrument(arm,ptr)),probe:true});
    }
    ++programs;
    return (options = {}) => {
      const {budget = 1, status = 0, miss = false, fault, entry = start} = options;
      const state = initial(options);
      const reset = () => {
        core.loadState(state,entry);
        core.setDowncount(budget);
      };
      const gate = status === 1 || status === 4;
      const exhausted = entry !== start && budget <= 1;
      reset();
      if (!gate) {
        const end = exhausted ? 1 : fault === undefined ? words.length : fault+1;
        for (let i=(entry-pc)/4;i<end;++i)
          assert.equal(core.interpretOne(),Number(i === fault));
      }
      const expected = snapshot();
      ram.set(core.ram());
      if (fault !== undefined) assert.equal(expected[240],pc+4*fault);
      for (const [i,{handle,probe}] of handles.entries()) {
        const label = [programs,cases,i].join(' ');
        reset();
        const before = bytes(base).slice();
        counters().fill(0n);
        assert.equal(core.runRegion(handle),status,label);
        assert.deepEqual(snapshot(),expected,label);
        assert.equal(Buffer.compare(core.ram(),ram),0,'Changed RAM '+label);
        const marked = !gate && !exhausted && probe;
        assert.deepEqual(Array.from(counters(),Number),marked ?
          [Number(!miss),Number(miss),Number(fault === undefined)] : [0,0,0],label);
        if (marked && miss) assert.deepEqual(bytes(ptr+24),before,'Effects before fallback '+label);
      }
      ++cases;
      if (gate || exhausted) ++gated;
      else if (miss) ++misses;
      else ++hits;
      return expected;
    };
  }

  try {
    const run = await prepare([load(0,3,0),load(1,4,0),math(25,0,0,1),math(21,2,0,1)]);
    if (!fprf) {
      run();
      run({values:[-0,2],budget:6});
      run({values:[1,-1],budget:7});
      run({msr:0x32,status:1});
      run({msr:0x2033,status:4});
      run({so:true,status:1});
      run({a:0xc0100000,miss:true});
      run({a:0x00100000,miss:true});
      run({b:scratch+5,miss:true,status:3,fault:1});
      run({a:scratch+1,miss:true,status:3,fault:0});
      run({values:[1,2**127],miss:true});
      run({a:scratch+4,b:scratch+4});
      for (const msr of [0x2132,0x2832,0x2932]) {
        run({msr,budget:6});
        run({msr,budget:7,values:[1,2**127],miss:true});
      }
      for (const value of [1,0x7fffff,0x7f800000,0xff800000,0x7fc00001,0xff800123])
        run({bits:[[1,value]],miss:true});
      for (const ni of [0,4]) {
        for (const [x,y] of [[0x800000,0x3f7fffff],[0x800000,0x3f800000],
          [0x800000,0x00800000],[0x7f7fffff,0x40000000]])
          run({bits:[[0,x],[1,y]],fpscr:0x60000|ni,miss:true});
      }
    }
    const first = [load(0,3,0),load(1,4,0)];
    const subtract = await prepare([...first,math(20,2,0,1),math(21,2,2,0)]);
    if (!fprf) {
      for (const fpscr of [0,0x20000,0x40000,0x60000]) {
        const state = subtract({fpscr,values:[-0,0]});
        assert.equal(state[36]&0x60000,fpscr);
      }
      subtract({bits:[[0,0x00800001],[1,0x00800000]],miss:true});
      subtract({values:[0,0]});
    }
    const alternate = await prepare([...first,math(25,1,0,1),math(20,2,1,0)],{secondary:true,ordered:true});
    if (!fprf) {
      for (const entry of [pc,pc+4]) {
        for (const budget of [1,2,7,8]) for (const x of [0,3]) {
          const state = alternate({entry,budget,values:[x,2]});
          assert.equal(state[47],entry === pc && budget === 1 ? pc+4 : x ? pc+28 : pc+2048);
        }
      }
      alternate({bits:[[1,0x7fc00001]],miss:true});
    }
    // An independent 27-op shape with ten loads, twelve products and
    // five additions/subtractions. Never execute private captured words.
    const many = Array.from({length:10},(_,i) => load(i,3+i%2,4*i));
    for (let i=0;i<12;++i) many.push(math(25,10+i%3,i%10,(i+1)%10));
    for (let i=0;i<5;++i) many.push(math(i%2 ? 20 : 21,2,10+i%3,11));
    const long = await prepare(many);
    if (!fprf) {
      long();
      long({budget:30,values:[-0,1,2,-3,4,-5,6,-7,8,-9,10]});
      long({bits:[[10,0x7f800001]],miss:true});
      long({bits:[[10,0x7f7fffff]],miss:true});
    }
    console.log('Dolphin scalar prefix comparisons',{fprf,programs,cases,hits,misses,gated,refused,composed});
  } finally {
    core.module._free(ptr);
  }
}
