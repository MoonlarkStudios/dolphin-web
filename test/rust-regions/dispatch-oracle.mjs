// SPDX-License-Identifier: GPL-2.0-or-later
// Only actual module dispatches train an edge. Fragment backedges, nested
// status-3 returns, budget stops and guest exceptions must bypass the probe.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {bindDispatch} from './dispatch-exit.js';
import {readWords} from './direct-oracle.mjs';
import {BatchPipeline} from './pipeline.js';

const release = new URL('../../compiler/target/wasm32-unknown-unknown/release/',import.meta.url);
const compiler = new WebAssembly.Module(readFileSync(new URL('examples/dispatch_exit.wasm',release)));
const research = new WebAssembly.Module(readFileSync(new URL(
  '../../research/wasm32-unknown-unknown/release/examples/dispatch_exit.wasm',release)));
const worker = new WebAssembly.Module(readFileSync(new URL('region_worker.wasm',release)));
const scratch = 0x80100000;

// Independently recover the code section size from the original
// assembler's output, including the body count and length prefixes.
function codeBytes(bytes) {
  let i = 8;
  while (i < bytes.length) {
    const id = bytes[i++];
    let length = 0, shift = 0;
    do {
      assert.ok(i < bytes.length && shift < 32);
      length += (bytes[i]&127)*2**shift;
      shift += 7;
    } while (bytes[i++]&128);
    assert.ok(i+length <= bytes.length);
    if (id === 10) return length;
    i += length;
  }
  assert.fail('Missing Wasm code section');
}

// Independent event model. The interpreter supplies architectural state,
// while each test spells out which *shared* dispatch tails should run.
function counters(mode,adapter,recipe) {
  const predictions = new Map(recipe.map(([entry,...targets]) => [entry,targets]));
  const seen = new Map();
  return (events,label) => {
    for (const [entry,target] of events) {
      if (!seen.has(entry)) seen.set(entry,[]);
      seen.get(entry).push(target);
    }
    const rows = adapter.snapshot();
    if (mode === 'verify')
      assert.deepEqual(rows.map(([entry]) => entry),[...predictions.keys()],label);
    const active = rows.filter(row => row[1]);
    assert.equal(active.length,seen.size,label);
    for (const [entry,targets] of seen) {
      const row = active.find(r => r[0] === entry);
      assert.ok(row,label);
      const [,visits,first,n1,second,n2,other] = row;
      const count = pc => targets.filter(t => t === pc).length;
      assert.equal(visits,targets.length,label);
      if (mode === 'train') {
        const [a,b] = new Set(targets);
        assert.equal(first,a,label);
        if (b !== undefined) assert.equal(second,b,label);
        assert.deepEqual([n1,n2,other],[count(a),count(b),targets.length-count(a)-count(b)],label);
      } else {
        const [a,b] = predictions.get(entry);
        const x = count(a), y = count(b);
        assert.deepEqual([first,n1,second,n2,other],[0,x,0,y,targets.length-x-y],label);
      }
    }
  };
}

export async function checkDispatch({core,pc,asm,snapshot,fprf,translate,bigEndian,
    coreAssembleOptions,assembleRegion,claimEntries}) {
  const m = core.module;
  const {assemble} = coreAssembleOptions(m);
  assert.ok(assemble.chain);
  const options = {...assemble,fragmentEntries:true};
  const [caller,fp,leaf,direct,outer,remote,exit] =
    Array.from({length:7},(_,i) => pc+0x40000+256*i);
  const next = caller+8;
  const inc = asm.addi(7,7,1);
  const mtlr6 = (31<<26) | (6<<21) | (8<<16) | (467<<1);
  const linked = (at,to) => [inc,asm.bl(at+4,to),asm.addi(4,7,1),asm.b(at+12,exit)];
  const groups = [];
  for (const members of [
    // Preserve non-address order to catch a lookup by sorted PC ordinal.
    [[leaf,[asm.addi(7,7,4),mtlr6,asm.blr()]],
      [caller,[inc,asm.bctrl(),0x90e50004,asm.b(caller+12,exit)]], // stw r7,4(r5)
      [direct,linked(direct,leaf)],[outer,linked(outer,direct)],
      [fp,[0x90e50000,0xc0280000,asm.blr()]]], // stw r7,0(r5); lfs f1,0(r8)
    [[remote,[asm.addi(7,7,9),asm.blr()]]]
  ]) {
    const jobs = [];
    for (const [entry,words] of members) {
      const job = await translate(words.map(w => w >>> 0),{entry});
      assert.ok(job.fragment && job.packet);
      jobs.push(job);
    }
    groups.push(jobs);
  }
  const single = [[caller,fp],[fp,next],[leaf,next],[remote,next]];
  // Both aliases of the caller resolve to one function locally and to the
  // same stub remotely. The selected PC must still reach the right entry.
  // Zero is a valid second prediction, distinct from an unused slot.
  const paired = [[caller,fp,remote],[fp,caller,next],[leaf,next,0],[remote,next,caller]];
  const mixed = [paired[0],single[1],paired[2],single[3]];
  const expectedRam = new Uint8Array(core.ram().length);
  let checks = 0, invalidations = 0;

  async function replay(mode,lower,recipe = [],selection = 'all') {
    const adapter = bindDispatch(m,mode,recipe === paired || recipe === mixed ? research : compiler,recipe,selection);
    const marked = mode === 'train' || mode === 'verify';
    const observe = marked && counters(mode,adapter,recipe);
    const batch = lower && new BatchPipeline(worker);
    let added = 0;
    const queues = groups.map(jobs => {
      const claimed = claimEntries(jobs.map(j => j.fragment));
      const fragments = lower ? claimed.map(f => batch.lower(f)) : claimed;
      const before = structuredClone(fragments);
      const patched = adapter.patch(fragments,options);
      assert.deepEqual(fragments,before);
      const changed = fragments.map(({entry}) => {
        const row = recipe.find(r => r[0] === entry);
        return mode === 'train' || mode !== 'control' && !!row &&
          (selection === 'all' || row.length === (selection === 'single' ? 2 : 3));
      });
      assert.deepEqual(patched.map((f,i) => f !== fragments[i]),changed);
      const unit = assembleRegion(patched,options);
      const entries = fragments.flatMap((f,i) => f.entries.map(at => [at,i]));
      assert.deepEqual(unit.entries,entries.sort(([a],[b]) => a-b));
      assert.deepEqual([unit.hintsConflicting,unit.hintsDropped],[0,0]);
      const reference = assembleRegion(fragments,options);
      const first = reference.helpers.length+4; // chain, f, inner and stub
      adapter.record(first,new Map(reference.entries.map(([at,i]) => [at,first+i])),codeBytes(unit.bytes));
      if (!changed.includes(true)) assert.deepEqual(unit.bytes,reference.bytes);
      else assert.ok(unit.bytes.length > reference.bytes.length);
      added += unit.bytes.length-reference.bytes.length;
      return () => {
        core.queueRegion(unit.bytes,entries.map(([at]) => at),
          jobs.map(({hash,ranges}) => ({hash,ranges})),unit.layout);
        core.serviceRegions();
      };
    });
    if (lower) assert.ok(batch.report().changed > 0);
    const report = await adapter.report();
    assert.deepEqual([report.modules,report.sites,report.skipped,report.added],[2,6,0,added]);
    const counts = mode === 'train' ? [0,0] : recipe === single ? [3,1] : recipe === mixed ? [3,3] : [4,4];
    assert.deepEqual([report.local,report.external],counts);
    const chainLog = [];
    function run(steps,events,{at = caller,target = fp,lr = next,budget = 32,end = exit,
        msr = 0x2032,trap = false,refuse = false,chains = 0} = {}) {
      const label = [mode,recipe === paired,lower,fprf,checks,at,target,budget].join(' ');
      const input = new Uint32Array(248);
      input.set([scratch,lr+3,12,scratch+8+Number(trap)],5);
      input.set([lr+3,target+3,0,msr],34); // both branch targets must clear the low bits
      input.set([0xabababab,0xcdcdcdcd,0x803f],176);
      const reset = () => { core.loadState(input,at); core.setDowncount(budget); };
      reset();
      for (let i=0; i<steps; ++i)
        assert.equal(core.interpretOne(),Number(trap && i+1 === steps),label);
      const expected = snapshot();
      assert.equal(expected[47],end,label);
      if (trap) {
        assert.equal(expected[240],fp+4,label);
        assert.equal(expected[242],scratch+9,label);
        assert.deepEqual(readWords(core,scratch,2),[13,0xcdcdcdcd],label);
      }
      expectedRam.set(core.ram());
      reset();
      const before = core.regionChainStats();
      assert.equal(core.dispatchRegion(),Number(!refuse),label);
      const after = core.regionChainStats();
      assert.equal(after.chained-before.chained,chains,label);
      chainLog.push(['chained','outOfTime','noRegion','refused'].map(k => after[k]-before[k]));
      assert.deepEqual(snapshot(),expected,label);
      assert.equal(Buffer.compare(core.ram(),expectedRam),0,label);
      assert.equal(m._DolphinWeb_RegionCallDepthForTest(-1),0,label);
      if (marked) observe(events,label);
      ++checks;
    }

    const hit = [caller,fp], alternate = [caller,remote], back = [remote,next];
    const local = () => run(7,[hit,[fp,next]]);
    const distant = () => run(6,[alternate,back],{target:remote,chains:2});
    assert.equal(core.regionCount(),0);
    core.setRegionsEnabled(true);
    core.setRegionChaining(true);
    try {
      for (const queue of queues) queue();
      assert.equal(core.regionCount(),9);
      local();
      distant();
      distant(); // warm chain cache
      run(7,[[caller,leaf],[leaf,next]],{target:leaf});
      run(5,[[leaf,direct+8]],{at:leaf,lr:direct+8});
      run(3,[[fp,0]],{at:fp,lr:0,end:0}); // zero is a real training key
      run(3,[[leaf,0]],{at:leaf,lr:0,end:0});
      // Land at the primary entry, execute the indirect call, then return
      // through the alternate entry. Both paths publish the same final PC.
      run(10,[[fp,caller],hit,[fp,next]],{at:fp,lr:caller});
      run(9,[[remote,caller],hit,[fp,next]],{at:remote,lr:caller,chains:1});
      run(4,[[caller,direct+8]],{target:direct+8});
      run(2,[[caller,fp+4]],{target:fp+4,end:fp+4}); // not a declared entry
      run(2,[[caller,0]],{target:0,end:0});
      run(4,[],{target:next}); // intra-fragment forward branch
      run(4,[],{target:caller,budget:4,end:caller});
      run(2,[],{at:next});
      for (const budget of [1,2]) run(2,[],{budget,end:fp});
      run(2,[],{target:remote,budget:2,end:remote});
      for (const budget of [3,5]) run(5,[hit],{budget,end:next});
      run(7,[hit,[fp,next]],{budget:6});
      run(2,[hit],{msr:0x32,end:fp,refuse:true});
      run(4,[hit],{trap:true,end:0x600});
      run(0,[],{msr:0x2022,end:caller,refuse:true});
      // A nested return can match immediately or skip the inner caller.
      run(7,[],{at:direct,lr:direct+8});
      run(9,[],{at:outer,lr:outer+8});
      core.setRegionChaining(false);
      local();
      run(2,[alternate],{target:remote,end:remote});
      run(2,[back],{at:remote,end:next});
      run(2,[[remote,caller]],{at:remote,lr:caller,end:caller});
      core.setRegionChaining(true);
      distant();

      // Mutating the predicted local target invalidates the caller and
      // every alternate entry together, including a cached remote return.
      const saved = readWords(core,fp,1);
      core.load(fp,bigEndian([asm.nop()]));
      core.invalidate(fp,4);
      try {
        run(2,[back],{at:remote,end:next});
        run(2,[[remote,caller]],{at:remote,lr:caller,end:caller});
        for (const late of [false,true]) {
          if (late) queues[0]();
          for (const at of [caller,next,fp]) run(0,[],{at,end:at,refuse:true});
          assert.equal(core.regionCount(),1);
        }
        ++invalidations;
      } finally { core.load(fp,bigEndian(saved)); }
      queues[0]();
      assert.equal(core.regionCount(),9);
      local();
      distant();
      return {chainLog,report};
    } finally {
      core.setRegionChaining(false);
      core.setRegionsEnabled(false);
      m._DolphinWeb_AotForgetRegionsForTest();
      assert.equal(core.regionCount(),0);
    }
  }

  for (const lower of [false,true]) {
    const training = await replay('train',lower);
    for (const recipe of [single,paired,mixed]) {
      const reference = await replay('control',lower,recipe);
      assert.deepEqual(reference.chainLog,training.chainLog);
      assert.equal(reference.report.roster,training.report.roster);
      for (const mode of ['verify','timing']) {
        const {chainLog,report} = await replay(mode,lower,recipe);
        assert.deepEqual(chainLog,reference.chainLog,mode);
        assert.equal(report.roster,reference.report.roster);
        assert.equal(report.candidate,reference.report.candidate);
        if (mode === 'timing' && recipe === mixed) {
          assert.equal(report.installed,report.candidate);
          assert.equal(report.added,reference.report.growth.all);
        }
      }
      if (recipe === mixed) for (const selection of ['single','double']) {
        const {chainLog,report} = await replay('timing',lower,recipe,selection);
        assert.deepEqual(chainLog,reference.chainLog);
        assert.equal(report.added,reference.report.growth[selection]);
        assert.equal(report.installed,reference.report.subsets[selection]);
        assert.equal(report.candidate,reference.report.candidate);
      }
    }
  }
  console.log('Dolphin dispatch comparisons',{fprf,checks,invalidations});
}
