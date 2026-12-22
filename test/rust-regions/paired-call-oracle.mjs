// SPDX-License-Identifier: GPL-2.0-or-later
// Installed synthetic callers. Compare against the actual interpreter at
// each budget boundary, including after a partial stack save or a trap in
// the resumed caller. Marking is a separate installation of identical code.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {instrumentSites} from '../gpr-traffic/emit.js';
import {readWords} from './direct-oracle.mjs';
import {recipeOwner} from './leaf-oracle.mjs';
import {pairedCallCompiler} from './paired-call.js';
import {BatchPipeline} from './pipeline.js';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const batchModule = new WebAssembly.Module(readFileSync(new URL(
  '../../compiler/target/wasm32-unknown-unknown/release/region_worker.wasm',import.meta.url)));
const scratch = 0x8010_0000, alias = 0xc010_0000;
const d = (op,t,a,offset) => (op << 26 | t << 21 | a << 16 | offset & 0xffff) >>> 0;

function body(asm,large) {
  const words = [];
  // The larger target commits its stack update before the first double
  // store can fault. Use three paired temporaries that overlap the saved
  // raw doubles, so the final loads must restore lane zero only.
  if (large) {
    words.push(asm.stwu(1,1,-48));
    for (let i=0; i<3; ++i) words.push(d(54,29+i,1,8+i*8));
  }
  for (let i=0; i<(large ? 13 : 6); ++i)
    words.push(d(56,i,i%2 ? 5 : 3,(i >> 1)*8));
  if (large) {
    for (let i=0; i<23; ++i) {
      const dst = 26 + i%6;
      const op = i < 6 ? 12+i%2 : 14+i%2;
      const addend = i < 6 ? 0 : dst;
      words.push(4 << 26 | dst << 21 | (i%12) << 16 | addend << 11 | 12 << 6 | op << 1);
    }
  }
  for (let i=0; i<6; ++i) words.push(d(60,large ? 26+i : i,4,i*8));
  if (large) {
    for (let i=0; i<3; ++i) words.push(d(50,29+i,1,8+i*8));
    words.push(asm.addi(1,1,48));
  }
  words.push(asm.blr());
  assert.equal(words.length,large ? 51 : 13);
  return words;
}

function initial(exit,{stack = scratch+256,src = scratch,dst = scratch+112,second = scratch+56,
    msr = 0x2032,so = false,gqr = 0,bits = [],lr = exit+3,round = 0,pending = 0}) {
  const state = new Uint32Array(248);
  state[1] = stack;
  state.set([src,dst,second],3);
  state.set([src-8,dst-16,second+8],12);
  state.set([0x18005500,so ? 0x80000000 : 0,lr,19,0x00015000|round,msr,gqr],32);
  state[46] = pending;
  for (let i=0; i<32; ++i)
    state.set([0x11223300+i,0x7ff00001,0x55667700+i,0xc0240000],48+4*i);
  state.fill(0xabababab,176,240);
  const data = new DataView(state.buffer,176*4,256);
  for (let i=0; i<26; ++i) data.setFloat32(4*i,i+1);
  for (const [at,value] of bits) data.setUint32(at,value);
  return state;
}

// The first three counters belong to the inline body. A miss replays
// the real direct call, so one visit can also set a public target bin.
function marked({fragment,edits},ptr,caller) {
  assert.equal(edits.length,1);
  const [{start,markers}] = edits;
  assert.equal(markers.length,caller ? 3 : 4);
  const sites = markers.map((offset,i) => ({
    offset:start+offset,address:ptr+8*(i+(caller ? 0 : 3))
  })).sort((a,b) => a.offset-b.offset);
  return instrumentSites({...fragment,sites});
}

const feModes = [0x2132,0x2832,0x2932]; // MSR.FE1, FE0, both
const hot = 0, cold = 1, interpreted = 2, fallback = 3;
const modes = ['pairOriginal','pairDirect','pairInline','pairCarry'];

export async function checkPairedCall({core,pc,asm,bigEndian,fprf,snapshot,translate,census,worker,api,lab,
    identity,regionHash,assembleRegion,coreAssembleOptions,claimEntries}) {
  const m = core.module;
  const {assemble} = coreAssembleOptions(m);
  assert.ok(assemble.chain);
  const host = {identity,regionHash,readWords:(at,n) => readWords(core,at,n)};
  const ptr = m._malloc(56) >>> 0;
  assert.ok(ptr && ptr%8 === 0);
  const counts = () => new BigUint64Array(m.HEAPU8.buffer,ptr,7);
  const expectedRam = new Uint8Array(core.ram().length);
  const visits = Array(7).fill(0);
  let comparisons = 0, decisions = 0, invalidations = 0;
  let refusals = 0, rejectedInputs = 0, controlDifferences = 0;
  const next = pc+16, leaf = pc+256, outer = pc+512;
  const tower = pc+640, bridge = pc+704, exit = pc+1024;
  async function fixture({large = true,helper = false,fpResume = false}) {
    // Only the continuation needs FP. Read a lane written by the target.
    const mfmsr = 31 << 26 | 10 << 21 | 83 << 1;
    const fmr = 63 << 26 | 10 << 21 | 3 << 11 | 72 << 1; // fmr f10,f3
    const programs = [
      [pc,[asm.addi(3,12,8),asm.addi(4,13,16),asm.addi(5,14,-8),asm.bl(pc+12,leaf),
        helper ? mfmsr : fpResume ? fmr : asm.addi(10,1,-4),asm.lwz(11,4,0),asm.b(next+8,exit)]],
      [leaf,body(asm,large)],
      [outer,[asm.addi(15,15,1),asm.bl(outer+4,pc),asm.addi(15,15,2),asm.b(outer+12,exit)]],
      [tower,[asm.addi(15,15,-1),asm.cmplwi(15,0),asm.beq(tower+8,tower+20),
        asm.bl(tower+12,bridge),asm.b(tower+16,exit),asm.bl(tower+20,pc),asm.b(tower+24,exit)]],
      [bridge,[asm.bl(bridge,tower),asm.b(bridge+4,exit)]]
    ];
    const jobs = [];
    for (const [entry,words] of programs) {
      for (let i=0; i<words.length; ++i) words[i] >>>= 0;
      const job = await translate(words,{entry});
      assert.ok(job.fragment && job.packet);
      jobs.push(job);
    }
    const owners = jobs.slice(0,2).map(recipeOwner);
    assert.deepEqual(owners.map(o => o.entries),[[pc,next],[leaf]]);
    const edges = [{caller:0,block:0,target:1}];
    const config = {owners,edges,recipe:hash(JSON.stringify({owners,edges}))};
    const image = {id:'fixture',functions:jobs.map(({entry,ranges,hash:source},i) =>
      ({entry,ranges,hash:source,sha256:hash(bigEndian(programs[i][1]))}))};
    return {programs,jobs,config,image,large,helper,fpResume};
  }

  // Put an unrelated outer frame first. The target also comes before
  // the caller. An insertion cannot rely on contiguous source order.
  const order = [2,1,3,4,0];
  function bind({programs,jobs,config,image},pass,batch) {
    const primary = new WeakMap();
    const compiler = pass && pairedCallCompiler(census,worker,host,config,pass);
    if (compiler) {
      const groups = [[...order]];
      compiler.group(image,groups);
      assert.deepEqual(groups,[order]);
      for (const [i,job] of jobs.entries()) {
        const {entry,hash,ranges,fragment} = job;
        const compile = compiler.bind(job,programs[i][1]);
        primary.set(fragment.code,{entry,hash,end:ranges[0][1],compile});
      }
    }
    const members = order.map(i => jobs[i]);
    const fragments = claimEntries(members.map(j => j.fragment));
    const before = structuredClone(fragments);
    const pipeline = batch && new BatchPipeline(batchModule);
    const lowered = pipeline ? fragments.map(f => pipeline.lower(f)) : fragments;
    if (batch) {
      for (const [i,f] of fragments.entries())
        if (f.entry === pc || f.entry === leaf) assert.notEqual(lowered[i].code,f.code);
    }
    return {compiler,primary,members,fragments,lowered,before};
  }

  // A continuation with fmr must branch forward only if !local64.
  // Pin the alternative redispatch, even after lowering the caller.
  function resumeGate({code,relocs}) {
    const call = relocs.find(r => r.kind === 'call' && r.targetPc === leaf);
    const suffix = [0x20,64,0x45,0x0d,0,0x41,0,0x21,63,0x0c,2,0x0b];
    const gate = code.findIndex((_,i) => i > call.offset && suffix.every((b,j) => code[i+j] === b));
    assert.ok(gate > call.offset);
    return gate;
  }

  // Prove that a stale or changed owner cannot be hidden by the other
  // owner's stores. In particular, mutate one local.get in the lowered
  // r3 publication while preserving every relocation and code length.
  function checkRefusals(f) {
    const prepare = () => bind(f,'pairCarry',true);
    const {compiler,primary,fragments,lowered} = prepare();
    const caller = lowered.find(o => o.entry === pc);
    const store = [0x20,0,0x20,11,0x36,2,32];
    const index = caller.code.findIndex((_,i) => store.every((b,j) => caller.code[i+j] === b));
    assert.ok(index > 19);
    caller.code[index+3] = 12;
    assert.throws(() => compiler.prepare(fragments,primary,true,lowered),/lowered block/);
    ++rejectedInputs;

    if (f.fpResume) {
      const batch = prepare();
      const loweredCaller = batch.lowered.find(o => o.entry === pc);
      loweredCaller.code[resumeGate(loweredCaller)+1] = 63;
      assert.throws(() => batch.compiler.prepare(batch.fragments,batch.primary,true,batch.lowered),
        /lowered block/);
      ++rejectedInputs;
    }

    for (const owner of [pc,leaf]) {
      const job = f.jobs.find(j => j.entry === owner);
      const words = f.programs.find(([entry]) => entry === owner)[1];
      const packet = job.packet.slice();
      packet[14] ^= 1;
      assert.ok(compiler.bind(job,words));
      assert.equal(compiler.bind({...job,packet},words),null);
      ++rejectedInputs;

      const {compiler:pending,fragments:group,primary:jobs,lowered:bodies} = prepare();
      pending.prepare(group,jobs,true,bodies);
      const other = group.find(o => o.entry === (owner === pc ? leaf : pc));
      core.load(owner,bigEndian([asm.nop()]));
      try {
        assert.throws(() => pending.take(other),/stale source/);
        ++rejectedInputs;
      } finally {
        core.load(owner,bigEndian([words[0]]));
      }
    }
  }

  // Stop at the first admitted instruction (before loading RAM) or the
  // first retained fallback instruction. Compare both outcomes to the
  // original frame right after the depth test. Even an overwritten store
  // would be observable here. Never issue actual MMIO or invalid accesses.
  function checkGuards(original,{fragment,edits},large) {
    const [{start,markers}] = edits;
    const end = start+markers[2];
    const heaps = fragment.relocs.filter(r => r.kind === 'heap' && r.offset > start && r.offset < end);
    assert.equal(heaps.length,1);
    assert.equal(fragment.code[heaps[0].offset-1],0x41);
    assert.equal(fragment.code[end],0x20);
    assert.deepEqual(fragment.code.subarray(end),original.code.subarray(start-4));
    const stop = (f,sites) => {
      const stopped = instrumentSites({...f,sites},
        {emit:({status,bytes}) => bytes ?? [0x41,status,0x0f]});
      const {bytes} = assembleRegion([stopped],{...assemble,fragmentEntries:true});
      const handle = core.compile(bytes);
      assert.ok(handle > 0);
      return handle;
    };
    const before = stop(original,[{offset:start-4,status:0}]);
    const outcomes = [{offset:heaps[0].offset-1,status:0},{offset:end,status:1}];
    const after = stop(fragment,outcomes);
    const limit = 0x80000000+core.ram().length;
    const span = large ? 56 : 24;
    for (const [reject,options] of [
      [0,{}],[0,{src:limit-span}],[0,{dst:alias+112}],[0,{src:scratch+1}],
      [1,{src:limit-span+1}],[1,{second:0xcc000000}],[1,{dst:limit-47}],
      [1,{dst:alias+113}],[1,{pending:8}],[1,{pending:32}],[1,{pending:128}],
      [1,{msr:0x2022}],[1,{msr:0x2012}],...feModes.map(msr => [0,{msr}]),
      [1,{msr:0x32}],[1,{round:3}],[1,{gqr:4}],
      ...(large ? [[1,{stack:scratch+255}],[1,{stack:alias+255}]] : [])
    ]) {
      const state = initial(exit,options);
      state.fill(scratch+176,3,6);
      const reset = () => {
        core.loadState(state,pc);
        core.setDowncount(5);
        m._DolphinWeb_RegionCallStats(0);
      };
      reset();
      assert.equal(core.runRegion(before),0,JSON.stringify(options));
      const expected = snapshot();
      expectedRam.set(core.ram());
      assert.equal(expected[47],leaf);
      assert.equal(expected[249],1);
      reset();
      assert.equal(core.runRegion(after),reject,JSON.stringify(options));
      assert.deepEqual(snapshot(),expected);
      assert.equal(Buffer.compare(core.ram(),expectedRam),0);
      ++decisions;
    }
    if (!large) return;

    // RegionGuardsHold refuses an unsafe FE state before any Wasm runs.
    // Exercise that gate and independently the inserted predicate by
    // copying r16/r17 into FPSCR/Exceptions after the original flush.
    // Stop on either outcome before a guest memory access or helper.
    const inject = stop(fragment,[{offset:start,bytes:[
      0x20,0,0x20,0,0x28,2,84,0x36,2,0xe4,5, // FPSCR (740) = r16
      0x20,0,0x20,0,0x28,2,88,0x36,2,0xec,5  // Exceptions (748) = r17
    ]},...outcomes]);
    for (const msr of feModes) {
      for (const [fpscr,pending] of [
        [8,0],[16,0],[32,0],[64,0],[128,0],[0x40000000,0],[0,1],[0,128]
      ]) {
        const label = JSON.stringify({msr,fpscr,pending});
        const state = initial(exit,{msr,pending});
        state[36] |= fpscr;
        state[16] = state[36];
        state[17] = pending;
        const reset = () => {
          core.loadState(state,pc);
          core.setDowncount(5);
        };
        reset();
        const entry = snapshot();
        expectedRam.set(core.ram());
        assert.equal(core.runRegion(after),4,label);
        assert.deepEqual(snapshot(),entry);
        assert.equal(Buffer.compare(core.ram(),expectedRam),0);

        state[36] = 0x15000;
        state[46] = 0;
        reset();
        assert.equal(core.runRegion(before),0);
        const expected = snapshot();
        expected[36] = state[16];
        expected[46] = pending;
        reset();
        assert.equal(core.runRegion(inject),1,label);
        assert.deepEqual(snapshot(),expected);
        assert.equal(Buffer.compare(core.ram(),expectedRam),0);
        ++decisions;
      }
    }
  }

  async function compile(f,pass,batch,mark) {
    const {compiler,primary,members,fragments,lowered,before} = bind(f,pass,batch);
    const unchanged = structuredClone(lowered);
    if (f.fpResume) resumeGate(lowered.find(o => o.entry === pc));
    compiler?.prepare(fragments,primary,true,lowered);
    const inline = pass === 'pairInline' || pass === 'pairCarry';
    const direct = inline || pass === 'pairDirect';
    const {large,helper} = f;
    const bodies = fragments.map((f,i) => {
      if (!direct) return lowered[i];
      const edit = compiler.take(f);
      const caller = f.entry === pc;
      if (f.entry !== leaf && !(caller && inline)) {
        assert.equal(edit,null);
        return lowered[i];
      }
      assert.ok(edit);
      assert.deepEqual(edit.fragment.entries,f.entries);
      if (mark && caller && !helper) checkGuards(lowered[i],edit,large);
      return mark ? marked(edit,ptr,caller) : edit.fragment;
    });
    if (compiler) {
      const report = await compiler.report();
      assert.equal(report.forwarded,pass === 'pairCarry' ? 3 : 0);
    }
    assert.deepEqual(fragments,before);
    assert.deepEqual(lowered,unchanged);
    const unit = assembleRegion(bodies,{...assemble,fragmentEntries:true});
    assert.deepEqual([unit.hintsDropped,unit.hintsConflicting],[0,0]);
    const entries = bodies.flatMap((f,i) => f.entries.map(entry => [entry,i]));
    assert.deepEqual(unit.entries,entries.sort(([a],[b]) => a-b));
    return {unit,members,inline,direct};
  }

  async function check(f,pass,batch,mark,installed) {
    const {unit,members,inline,direct,read} = installed ?? await compile(f,pass,batch,mark);
    const entries = unit.entries.map(([entry]) => entry);
    const queue = () => {
      core.queueRegion(unit.bytes,entries,members.map(({ranges,hash}) => ({ranges,hash})),unit.layout);
      core.serviceRegions();
    };
    const {large,helper,programs,fpResume} = f;
    const length = programs[1][1].length, spent = 4+length;
    const zero = Array(7).fill(0);
    const reset = (entry,state,budget) => {
      core.loadState(state,entry);
      core.setDowncount(budget);
      counts().fill(0n);
    };
    function run({entry = pc,budget = 128,path = hot,stats = false,trap,unaligned = false,
        ...options} = {}) {
      const label = [fprf,pass,batch,mark,large,helper,fpResume,entry,budget,path,comparisons].join(' ');
      const state = initial(exit,options);
      const capped = entry === bridge, deep = capped || entry === tower;
      const nested = entry === outer, caller = nested || entry === pc || deep;
      if (deep) state[15] = 32;
      // The three old argument registers differ from the actual inputs.
      // A missed publication or an incorrect cached base cannot pass by
      // reusing the input that the caller intended to write.
      if (caller) state.fill(scratch+176,3,6);
      const gated = options.so || (fpResume && entry === next && options.msr === 0x32);
      const head = deep ? 5*state[15]-1+Number(capped) : nested ? 2 : 0;
      const reaches = caller && !gated && budget > head;
      const invokes = reaches && budget > head+4;
      const rejected = options.msr === 0x32;
      const executes = (invokes || entry === leaf) && !rejected;
      const resumes = entry === next || (caller && executes && budget > head+spent && !trap);
      let steps = gated ? 0 : head + (reaches ? 4 : 0) +
        (executes ? length : 0) + (resumes ? 3 : 0);
      let end = gated ? entry : caller && !reaches ? pc :
        caller && !executes ? leaf : resumes || entry === leaf ? exit : next;
      if (trap === leaf+4) {
        steps = head+6;
        end = 0x600;
      } else if (trap === next) {
        steps = entry === next ? 1 : head+spent+1;
        end = 0x700;
      }
      reset(entry,state,budget);
      for (let i=0; i<steps; ++i)
        assert.equal(core.interpretOne(),Number(!!trap && i+1 === steps),label);
      const expected = snapshot();
      expectedRam.set(core.ram());
      assert.equal(expected[47],end,label);
      if (trap) assert.equal(expected[240],trap,label);
      if (trap === leaf+4) assert.equal(expected[1],state[1]-48,label);
      if (!trap) assert.equal(expected[249]|0,budget-steps,label);

      reset(entry,state,budget);
      const statsAt = m._DolphinWeb_RegionCallStats(Number(stats)) >>> 0;
      const previous = read?.();
      assert.equal(core.dispatchRegion(),Number(!gated && !rejected),label);
      const actual = snapshot();
      if (unaligned && !direct) {
        // The existing cache-inhibited C++ store discrepancy also occurs
        // behind a real call. Stop at return, before a continuation can
        // read the changed bytes. Only the six touched pairs and their
        // enclosing eight-byte MMU intervals may differ.
        assert.notDeepEqual(actual.subarray(204,218),expected.subarray(204,218),label);
        assert.deepEqual(actual.subarray(0,204),expected.subarray(0,204),label);
        assert.deepEqual(actual.subarray(218),expected.subarray(218),label);
        const at = scratch & 0x01ffffff;
        assert.equal(Buffer.compare(core.ram().subarray(0,at+112),expectedRam.subarray(0,at+112)),0,label);
        assert.equal(Buffer.compare(core.ram().subarray(at+168),expectedRam.subarray(at+168)),0,label);
        ++controlDifferences;
      } else {
        assert.deepEqual(actual,expected,label);
        assert.equal(Buffer.compare(core.ram(),expectedRam),0,'MEM1 '+label);
      }
      assert.equal(m._DolphinWeb_RegionCallDepthForTest(-1),0,label);
      if (stats) {
        const depth = Number(invokes)+Number(nested && reaches);
        assert.deepEqual(Array.from(new Uint32Array(m.HEAPU8.buffer,statsAt,6)),
          [depth,0,0,0,0,depth],label);
      }
      const hits = zero.slice();
      if (mark) {
        const atSlot = inline && invokes && !capped;
        const fused = atSlot && !rejected && !stats && path < interpreted;
        if (atSlot) ++hits[fused ? path : 2];
        if (direct && executes && !fused) ++hits[3+path];
        hits.forEach((n,i) => { visits[i] += n; });
      }
      if (read) {
        const delta = read().map((n,i) => n-previous[i]);
        assert.deepEqual(delta,hits.slice(3),label);
        assert.deepEqual(Array.from(counts(),Number),zero,label);
      } else assert.deepEqual(Array.from(counts(),Number),hits,label);
      ++comparisons;
    }

    assert.equal(core.regionCount(),0);
    core.setRegionsEnabled(true);
    core.setRegionChaining(true);
    try {
      queue();
      assert.equal(core.regionCount(),entries.length);
      if (helper) {
        const msr = 0x6032;
        run({msr,budget:spent});
        run({msr,budget:spent+1,trap:next});
        run({msr:0x6932,budget:spent+1,trap:next});
        run({msr,entry:outer,trap:next});
        run({msr,entry:next,trap:next});
        return;
      }
      for (const budget of [1,3,4,5,spent-1,spent,spent+1,spent+3,128]) run({budget});
      for (const budget of [2,6,7,spent+2,spent+3,128]) run({entry:outer,budget});
      // Self-recursion reuses the same fragment. Alternate two real
      // functions for 32 rounds, entering at depth 63 or 64. Only the
      // latter must tail-call the public callee past the depth cap.
      run({entry:tower,budget:spent+159});
      run({entry:bridge,budget:spent+160});
      run({entry:next});
      run({entry:leaf});
      run({so:true});
      run({msr:0x32});
      if (fpResume) {
        // The caller can publish the branch before FP refusal. Starting
        // directly at the resumed block must refuse without any change.
        run({msr:0x32,entry:next});
        run({msr:0x32,entry:outer});
      }
      run({stats:true});
      run({stats:true,entry:outer});
      run({src:alias});
      run({dst:alias+112});
      run({dst:scratch,second:alias+56});
      run({gqr:4,path:fallback});
      run({round:1,path:fallback});
      run({bits:[[56,0x7fc01234]],path:cold});
      run({bits:[[56,0x7f800000]],entry:outer,path:cold});
      run({dst:alias+113,path:interpreted,budget:spent,unaligned:true});
      if (large) {
        run({stack:scratch+255,path:fallback,trap:leaf+4});
        run({stack:scratch+255,path:fallback,entry:outer,trap:leaf+4});
        run({bits:[[0,0x7f000000],[48,0x7f000000]],path:cold});
        for (const msr of feModes) {
          run({msr});
          // Overflow switches to the arithmetic helper. Stop on the
          // exact return boundary and one guest cycle past the return.
          for (const budget of [spent,spent+1])
            run({msr,budget,bits:[[0,0x7f000000],[48,0x7f000000]],path:cold});
        }
      }
      if (!mark || !(inline || read)) return;
      for (const at of [pc,next,leaf,outer]) {
        const saved = readWords(core,at,1);
        core.load(at,bigEndian([asm.nop()]));
        core.invalidate(at,4);
        // Late arrival of previously compiled code must not resurrect
        // an unchanged caller when a different member was invalidated.
        for (const late of [false,true]) {
          const prior = read?.();
          if (late) queue();
          for (const entry of [...entries.filter(e => e !== at),at]) {
            reset(entry,initial(exit,{}),128);
            const before = snapshot();
            expectedRam.set(core.ram());
            assert.equal(core.dispatchRegion(),0);
            assert.deepEqual(snapshot(),before);
            assert.equal(Buffer.compare(core.ram(),expectedRam),0);
            assert.deepEqual(Array.from(counts(),Number),zero);
          }
          assert.equal(core.regionCount(),0);
          if (read) assert.deepEqual(read(),prior);
        }
        core.load(at,bigEndian(saved));
        queue();
        assert.equal(core.regionCount(),entries.length);
        run({entry:outer});
        ++invalidations;
      }
    } finally {
      m._DolphinWeb_RegionCallStats(0);
      core.setRegionChaining(false);
      core.setRegionsEnabled(false);
      m._DolphinWeb_AotForgetRegionsForTest();
      assert.equal(core.regionCount(),0);
    }
  }

  try {
    for (const options of [{large:false},{},{helper:true},{fpResume:true}]) {
      const f = await fixture(options);
      if (!fprf && !f.helper) checkRefusals(f);
      for (const batch of [false,true]) {
        if (fprf) {
          for (const pass of modes) {
            await assert.rejects(compile(f,pass,batch,false),/Invalid paired call layout/);
            ++refusals;
          }
          await check(f,null,batch,false);
        } else {
          for (const pass of modes) {
            await check(f,pass,batch,false);
            if (pass !== 'pairOriginal') await check(f,pass,batch,true);
          }
        }
      }
    }
    console.log('Dolphin paired-call comparisons',
      {fprf,comparisons,decisions,invalidations,refusals,rejectedInputs,controlDifferences,visits});
    if (process.env.DOLPHIN_GATHER_STORE === '1') {
      const {checkPublicPair} = await import('./public-pair-oracle.mjs');
      comparisons = invalidations = controlDifferences = 0;
      visits.fill(0);
      for (const options of [{},{helper:true},{fpResume:true}]) {
        const f = await fixture(options);
        await checkPublicPair({core,api,lab,fprf,translate,claimEntries,assemble,assembleRegion,bigEndian},
          f,order.map(i => f.jobs[i]),(installed,mode,fifo) =>
            check(f,'publicPair-'+mode+'-'+fifo,true,!!installed.read,installed));
      }
      assert.equal(invalidations,fprf ? 0 : 16);
      assert.equal(comparisons,fprf ? 0 : 574);
      assert.equal(controlDifferences,fprf ? 0 : 4);
      assert.deepEqual(visits.slice(3),fprf ? [0,0,0,0] : [108,36,4,16]);
      console.log('Dolphin public pair comparisons',
        {fprf,comparisons,invalidations,controlDifferences,visits:visits.slice(3)});
    }
  } finally {
    m._free(ptr);
  }
}
