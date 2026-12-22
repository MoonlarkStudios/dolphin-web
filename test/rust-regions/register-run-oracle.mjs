// SPDX-License-Identifier: GPL-2.0-or-later
// Adjacent synthetic one-instruction members retain independent source
// hashes and public entries. Only their installation unit is shared.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {instrumentSites} from '../gpr-traffic/emit.js';
import {readWords} from './direct-oracle.mjs';
import {BatchPipeline} from './pipeline.js';
import {registerRunCompiler} from './register-run.js';

const release = new URL('../../compiler/target/wasm32-unknown-unknown/release/',import.meta.url);
const worker = new WebAssembly.Module(readFileSync(new URL('examples/register_run.wasm',release)));
const batchWorker = new WebAssembly.Module(readFileSync(new URL('region_worker.wasm',release)));
const pinned = process.env.DOLPHIN_PLACEMENT_WORKER;
const reference = pinned && new WebAssembly.Module(readFileSync(pinned));
const mem1 = 0x80000000, scratch = 0x80100000, cached = scratch+128;
const access = (op,r) => (op<<26 | r<<21 | 11<<16 | (4*(r-32)&0xffff)) >>> 0;

function initial(addr,lr,msr) {
  const state = new Uint32Array(248);
  for (let i = 0; i < 32; ++i) state[i] = 0x8a456700+i;
  state[5] = scratch+1; // misaligned lfs in a caller's continuation
  state[11] = addr;
  state.set([0x76543210,0x60000000,lr,0xabcdef01,0,msr],32);
  const data = new DataView(state.buffer,176*4,256);
  for (let i = 0; i < 64; ++i) data.setUint32(i*4,0xf1234500+i);
  return state;
}

function variants(result,sources,address) {
  const {fragments,edits} = result;
  assert.equal(fragments.length,sources.length);
  assert.deepEqual(fragments.at(-1),sources.at(-1));
  assert.deepEqual(edits.map(e => e.pc),sources.slice(0,-1).map(f => f.entry));
  const marked = fragments.map((f,i) => {
    const source = sources[i];
    assert.deepEqual(f.entries,source.entries);
    assert.equal(f.layout,source.layout);
    assert.deepEqual(f.heapBases,source.heapBases);
    if (i === edits.length) return f;
    const {start,hot,fallback} = edits[i];
    assert.ok(start >= 19 && hot > start && fallback > hot && fallback < f.code.length);
    assert.deepEqual(f.code.slice(fallback),source.code.slice(start));
    return instrumentSites({...f,sites:[{offset:hot,address:address+16*i},
      {offset:fallback,address:address+16*i+8}]});
  });
  // Stop on either side of admission, before any guest access. Unsafe
  // ranges must never be exercised against the test core's absent MMIO.
  const {hot,fallback} = edits[0];
  const stop = instrumentSites({...fragments[0],sites:[{offset:hot},{offset:fallback}]},
    {emit:({offset}) => [0x41,offset === hot ? 6 : 7,0x0f]});
  return {marked,stop};
}

function checkRefusals(compile,jobs,fragments) {
  const refuse = (input,final = fragments) => assert.equal(compile(input,final),null);
  refuse(jobs.toReversed(),fragments.toReversed());
  refuse(jobs,fragments.toReversed());
  refuse(jobs.with(1,jobs[0]));
  for (const [i,job] of jobs.entries()) {
    refuse(jobs.with(i,{...job,words:job.words.with(0,job.words[0]^4)}));
    for (const k of [3,4,9,10,11,14,15,16])
      refuse(jobs.with(i,{...job,packet:job.packet.with(k,job.packet[k]^1)}));
    refuse(jobs,fragments.with(i,{...fragments[i],entries:[]}));
  }
}

export async function checkRegisterRun({core,pc,asm,bigEndian,cppRegion,snapshot,fprf,translate,
    claimEntries,base,identity,regionHash,assembleRegion,coreAssembleOptions},lanes = false) {
  const compile = registerRunCompiler(worker,{identity,regionHash,
    readWords:(at,n) => readWords(core,at,n)},lanes);
  const m = core.module;
  const address = m._malloc(18*16) >>> 0;
  assert.ok(address && address%8 === 0 && base);
  const start = pc+0x50000, caller = start+256, outer = start+512, trap = start+768, exit = start+1024;
  const original = core.ram().slice(), expectedRam = new Uint8Array(original.length);
  const end = mem1+original.length;
  const raw = () => new Uint8Array(m.HEAPU8.buffer,base,4480+8*4);
  let cases = 0, guards = 0, invalidations = 0;

  async function job(entry,words) {
    const result = await translate(words,{entry});
    assert.ok(result.packet && result.fragment);
    return {...result,words:Uint32Array.from(words)};
  }

  function reset(entry,state,budget) {
    core.loadState(state,entry);
    core.setDowncount(budget);
  }

  async function exercise(op,first,tail,batch) {
    const singles = tail-first, cost = 33-first;
    const jobs = [];
    const at = i => start+4*i;
    for (let i = 0; i < singles; ++i) jobs.push(await job(at(i),[access(op,first+i)]));
    const last = Array.from({length:32-tail},(_,i) => access(op,tail+i));
    jobs.push(await job(at(singles),[...last,asm.blr()]));
    const peers = [];
    for (const entry of [caller,outer,trap]) {
      const to = entry === outer ? caller : start;
      const continuation = entry === trap ? 0xc0250000 : asm.addi(6,31,9);
      peers.push(await job(entry,[asm.addi(7,7,1),asm.bl(entry+4,to),continuation,asm.b(entry+12,exit)]));
    }
    const owners = claimEntries([...jobs,...peers].map(j => j.fragment));
    const pipeline = batch && new BatchPipeline(batchWorker);
    const bodies = pipeline ? owners.map(f => pipeline.lower(f)) : owners;
    if (pipeline && reference) {
      const control = new BatchPipeline(reference);
      assert.deepEqual(owners.map(f => control.lower(f)),bodies);
      assert.deepEqual(control.report(),pipeline.report());
    }
    const sources = bodies.slice(0,jobs.length), callers = bodies.slice(jobs.length);
    const before = structuredClone(sources);
    const candidate = (input,final) => compile(input,final,owners.slice(0,jobs.length));
    const result = candidate(jobs,sources);
    assert.deepEqual(sources,before);
    const tag = [op,first,tail,fprf,batch].join('/');
    assert.ok(result,'Missing register run '+tag);
    if (first === 27) {
      checkRefusals(candidate,jobs,sources);
      const originalWord = jobs[0].words[0];
      let changed = false;
      const stale = registerRunCompiler(worker,{identity,regionHash,readWords(entry,n) {
        if (!changed && entry === at(singles)) {
          changed = true;
          core.load(start,bigEndian([asm.nop()]));
        }
        return readWords(core,entry,n);
      }},lanes);
      try {
        assert.equal(stale(jobs,sources,owners.slice(0,jobs.length)),null);
        assert.equal(changed,true);
        assert.deepEqual(sources,before);
      } finally {
        core.load(start,bigEndian([originalWord]));
      }
    }
    const {marked,stop} = variants(result,sources,address);
    const counters = () => new BigUint64Array(m.HEAPU8.buffer,address,2*singles);
    const handles = [sources,result.fragments,marked].map(group => cppRegion(...group,...callers));
    const baseline = core.ram().slice();

    function run(steps,{entry = start,budget = 64,addr = cached,lr = exit+3,msr = 0x2032,
        next = exit,status = 0,hits = [0],installed = false} = {}) {
      const state = initial(addr,lr,msr);
      const label = [tag,cases,steps,entry,budget].join(' ');
      const restore = () => {
        core.ram().set(baseline);
        reset(entry,state,budget);
        counters().fill(0n);
      };
      restore();
      for (let i = 0; i < steps; ++i)
        assert.equal(core.interpretOne(),Number(status === 3 && i === steps-1),label);
      const expected = snapshot();
      assert.equal(expected[47],next,label);
      if (status !== 3) assert.equal(expected[249]|0,budget-steps,label);
      expectedRam.set(core.ram());
      for (const [i,handle] of handles.entries()) {
        restore();
        if (i === 2 && installed) assert.equal(core.dispatchRegion(),1,label);
        else assert.equal(core.runRegion(handle),status,label);
        assert.deepEqual(snapshot(),expected,label);
        assert.equal(Buffer.compare(core.ram(),expectedRam),0,'MEM1 '+label);
        assert.equal(m._DolphinWeb_RegionCallDepthForTest(-1),0,label);
        const counts = Array(2*singles).fill(0);
        if (i === 2) for (const slot of hits) ++counts[slot];
        assert.deepEqual(Array.from(counters(),Number),counts,'admission '+label);
      }
      ++cases;
      return expected;
    }

    // Each single operation has a budget exit. The final accesses and
    // return are one block and consume their entire charge together.
    for (let i = 0; i <= singles; ++i) {
      run(cost-i,{entry:at(i),hits:i === singles ? [] : [2*i]});
      if (i < singles) run(1,{entry:at(i),budget:1,next:at(i+1),hits:[2*i+1]});
    }
    if (first !== 27) return;
    const missed = [1,3];
    run(1,{budget:0,next:at(1),hits:[1]});
    run(2,{budget:2,next:at(2),hits:missed});
    for (const budget of [3,cost-1,cost,cost+1]) run(cost,{budget});
    run(cost,{addr:mem1+4*(32-first)});
    run(cost,{addr:end});
    // A load may read its own instruction bytes. Only an overlapping
    // store risks executing stale code later in the combined suffix.
    if (op === 32) run(cost,{addr:at(cost-1)});
    run(cost,{addr:cached+0x40000000,hits:missed});
    for (const low of [1,2,3]) run(cost,{addr:cached+low,hits:missed});
    run(cost,{msr:0x32});
    run(0,{entry:at(3),next:at(3),status:1,hits:[]});
    run(0,{msr:0x2033,next:start,status:4,hits:[]});
    // LR can revisit a public member or point at a private tail word.
    run(cost+1,{lr:at(1)+3,budget:cost+1,next:at(2),hits:[1,3,3]});
    run(cost,{lr:at(3)+3,next:at(3),hits:missed});
    for (const [entry,prefix] of [[caller,2],[outer,4]]) {
      run(prefix,{entry,budget:prefix,next:start,hits:[]});
      run(prefix+1,{entry,budget:prefix+1,next:at(1),hits:[1]});
      run(prefix+cost,{entry,budget:prefix+cost,next:caller+8});
      run(prefix+cost+2,{entry,budget:prefix+cost+1});
    }
    // An alignment exception in the first resumed instruction must see
    // all prior register and memory writes, even through the slow path.
    for (const addr of [cached,cached+1]) {
      const state = run(cost+3,{entry:trap,addr,status:3,next:0x600,hits:addr === cached ? [0] : missed});
      assert.equal(state[240],trap+8);
      assert.equal(state[242],scratch+1);
    }
    const probe = cppRegion(stop);
    function probeState(state,status,budget = 64) {
      reset(start,state,budget);
      const before = raw().slice();
      expectedRam.set(core.ram());
      assert.equal(core.runRegion(probe),status,tag+' guard '+guards);
      assert.deepEqual(raw(),before);
      assert.equal(Buffer.compare(core.ram(),expectedRam),0);
      ++guards;
    }
    function guard(addr,admit = false,lr = exit+3,budget = 64) {
      probeState(initial(addr,lr,0x2032),admit ? 6 : 7,budget);
    }
    guard(cached,true);
    for (const pending of [8,32,128])
      probeState(initial(cached,exit,0x2032).with(46,pending),7);
    for (const msr of [0x2012,0x2022]) probeState(initial(cached,exit,msr),7);
    // XER.SO is rejected by the original entry shell before either marker.
    probeState(initial(cached,exit,0x2032).with(33,0xe0000000),1);
    if (op === 36) {
      // Writes end just before the code, overlap its first or last word,
      // or begin immediately after the terminal blr.
      guard(start,true);
      guard(start+4);
      guard(at(cost-1)+4*(32-first));
      guard(at(cost)+4*(32-first),true);
    }
    for (const addr of [mem1+16,end+4,0,12,0xfffffff0,0xcc008010]) guard(addr);
    for (let i = 0; i < cost; ++i) guard(cached,false,at(i)+3);
    guard(cached,false,exit,singles);
    guard(cached,false,exit,-1);

    const unit = assembleRegion([...marked,...callers],{...coreAssembleOptions(m).assemble,fragmentEntries:true});
    const entries = unit.entries.map(([entry]) => entry);
    const members = [...jobs,...peers].map(({hash,ranges}) => ({hash,ranges}));
    assert.deepEqual(entries,[start,at(1),at(2),caller,caller+8,outer,outer+8,trap,trap+8]);
    const queue = () => {
      core.queueRegion(unit.bytes,entries,members,unit.layout);
      core.serviceRegions();
    };
    assert.equal(core.regionCount(),0);
    core.setRegionsEnabled(true);
    core.setRegionChaining(true);
    try {
      queue();
      assert.equal(core.regionCount(),entries.length);
      run(cost+6,{entry:outer,installed:true});
      // Invalidate through both effective aliases. An interior tail word
      // has no public entry and still has to invalidate the entire unit.
      const alias = 0x40000000;
      for (const changed of [start,at(1),at(2),at(cost-1),at(1)+alias,at(cost-2)+alias]) {
        counters().fill(0n);
        core.load(changed,bigEndian([asm.nop()]));
        assert.equal(candidate(jobs,sources),null,'stale live source');
        core.invalidate(changed,4);
        for (const late of [false,true]) {
          if (late) queue();
          // An ordinary invalidation marks the whole unit unverified.
          // The next dispatch rechecks the hashes and drops stale code.
          for (const entry of entries) {
            reset(entry,initial(cached,exit,0x2032),64);
            // JitOracleLoadState also writes the scratch window in MEM1.
            expectedRam.set(core.ram());
            const state = snapshot();
            assert.equal(core.dispatchRegion(),0);
            assert.deepEqual(snapshot(),state);
            assert.equal(Buffer.compare(core.ram(),expectedRam),0);
            assert.deepEqual(Array.from(counters(),Number),Array(2*singles).fill(0));
            assert.equal(core.regionCount(),0);
          }
        }
        core.ram().set(baseline);
        queue();
        assert.equal(core.regionCount(),entries.length);
        run(cost,{installed:true});
        ++invalidations;
      }
    } finally {
      core.setRegionChaining(false);
      core.setRegionsEnabled(false);
      m._DolphinWeb_AotForgetRegionsForTest();
    }
  }

  try {
    for (const op of [32,36]) {
      for (const batch of [false,true]) await exercise(op,27,29,batch);
      await exercise(op,30,31,false);
      await exercise(op,14,29,true);
    }
    console.log('Dolphin register-run comparisons',{fprf,lanes,cases,guards,invalidations});
  } finally {
    core.ram().set(original);
    m._free(address);
  }
}
