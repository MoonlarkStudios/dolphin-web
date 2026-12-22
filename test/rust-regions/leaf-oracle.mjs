// SPDX-License-Identifier: GPL-2.0-or-later
// Use actual installed modules for every arm. A normal indirect return
// can cross two module boundaries or unwind a pending direct call.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {instrumentSites} from '../gpr-traffic/emit.js';
import {readWords} from './direct-oracle.mjs';
import {leafCompiler} from './leaf-region.js';
import {blockPass} from './live-blocks.js';
import {BatchPipeline} from './pipeline.js';
import {placedSnapshot} from './placement-proof.js';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const worker = new WebAssembly.Module(readFileSync(new URL(
  '../../compiler/target/wasm32-unknown-unknown/release/region_worker.wasm',import.meta.url)));

export {owner as recipeOwner};

function owner({entry, fragment:{entries}, packet}) {
  const lengths = [], ops = [];
  let at = 8;
  for (const start of entries) {
    assert.equal(packet[at], start);
    const n = packet[at + 4];
    lengths.push(n);
    at += 5;
    for (let i = 0; i < n; ++i, at += 12) ops.push([packet[at],packet[at+1]]);
  }
  assert.equal(at, packet.length);
  return {entry, entries, lengths, digest:hash(JSON.stringify(ops))};
}

// Exercise the browser rewrite hook against the same installed bodies as
// the direct API. Its borrowed packet must be read before the next job.
// The hook pins the off-mode player layout. Use the direct API alone for
// the other flag mode and for the oracle's separate per-site counters.
export async function placedOracle({m, host, census, analysis, config, callCompiler, pass, control,
    fprf, marked, batch, groups, image, jobs, programs, translate}) {
  const pipeline = batch && new BatchPipeline(worker);
  const api = {regionHash:host.regionHash, coreAotKeyParts:host.identity,
    coreHeapBases:() => host.identity().heapBases};
  const blocks = !fprf && !marked && blockPass(m,api,{
    mode:control ? 'control' : 'timing', pass, census, analysis, placed:true, placedSnapshot,
    callCompiler(c,w,h,unused,p,k,options) {
      assert.equal(options.placed,true);
      return callCompiler(c,w,h,config,p,k,options);
    }
  });
  if (blocks) {
    const order = structuredClone(groups);
    blocks.group(image,order);
    assert.deepEqual(order,groups);
    for (const [i,job] of jobs.entries()) {
      const fresh = await translate(programs[i][1],{entry:job.entry});
      assert.deepEqual(fresh.fragment,job.fragment);
      assert.deepEqual(fresh.packet,job.packet);
      blocks.capture(m,image.functions[i],job);
      blocks.remember(image.functions[i],job);
    }
  }
  const transcript = [];
  let inputBytes = 0, outputBytes = 0, body;
  return {
    lower(fragments) {
      const lowered = pipeline ? fragments.map(f => pipeline.lower(f)) : fragments;
      transcript.push(fragments.length);
      for (const [i,f] of fragments.entries()) {
        const {entry,entries,code} = f;
        const {hash,ranges} = jobs.find(job => job.entry === entry);
        transcript.push(entry,code.length,entries.length,...entries,1,ranges[0][1],
          parseInt(hash.slice(8),16),parseInt(hash.slice(0,8),16));
        assert.equal(lowered[i].entries,entries);
        if (batch && entry === config.owners[0].entry) assert.notDeepEqual(lowered[i].code,code);
        inputBytes += lowered[i].code.length;
      }
      return lowered;
    },
    rewrite(fragments,lowered,bodies) {
      if (!blocks) return bodies;
      const result = blocks.rewrite(fragments,true,lowered);
      assert.deepEqual(result,bodies);
      for (const f of bodies) {
        outputBytes += f.code.length;
        if (!control && f.entry === config.owners[0].entry) body = hash(placedSnapshot(f));
      }
      return result;
    },
    async report(direct) {
      assert.equal(direct.placed,true);
      if (pipeline) {
        const stats = pipeline.report();
        assert.equal(stats.fragments,jobs.length);
        assert.equal(stats.outputBytes,inputBytes);
        assert.ok(stats.changed > 0);
      }
      if (!blocks) return;
      const {inputs,call,stats} = await blocks.report();
      const bytes = jobs.reduce((n,job) => n+job.fragment.code.length,0);
      assert.deepEqual(inputs,{groups:groups.length,fragments:jobs.length,captured:jobs.length,bytes,
        digest:hash(Uint32Array.from(transcript))});
      const {insertion,...recipe} = call;
      assert.deepEqual(recipe,direct);
      if (control) {
        assert.equal(insertion,undefined);
        assert.equal(stats,undefined);
      } else {
        assert.equal(insertion.body,body);
        assert.match(insertion.emission,/^[0-9a-f]{64}$/);
        assert.deepEqual([stats.changed,stats.blocks,stats.inputBytes,stats.outputBytes],
          [1,config.edges.length,inputBytes,outputBytes]);
      }
    }
  };
}

function verifyEdit(owner,{fragment,edits}) {
  const code = owner.code.slice();
  const relocs = owner.relocs.map(r => ({...r}));
  let retained = 0, delta = 0;
  for (const {start,end,bytes} of edits) {
    assert.equal(start,end);
    assert.ok(start > retained);
    assert.deepEqual(fragment.code.subarray(retained+delta,start+delta),code.subarray(retained,start));
    assert.deepEqual(fragment.code.subarray(start+delta,start+delta+bytes.length),bytes);
    for (const [i,r] of owner.relocs.entries()) if (r.offset >= start) relocs[i].offset += bytes.length;
    retained = start;
    delta += bytes.length;
  }
  assert.deepEqual(fragment.code.subarray(retained+delta),code.subarray(retained));
  assert.deepEqual(fragment,{...owner,code:fragment.code,relocs});
}

// Keep the two sites separate. A wrong branch depth can otherwise
// execute the second guard instead of the first and preserve the total.
function counted({fragment, edits}, ptr) {
  const sites = [];
  let delta = 0;
  for (const [i,{start,end,bytes,markers}] of edits.entries()) {
    assert.equal(start, end);
    assert.equal(markers.length, 4);
    assert.deepEqual(fragment.code.subarray(start + delta, start + delta + bytes.length), bytes);
    for (const [j,at] of markers.entries()) {
      assert.ok(Number.isInteger(at) && at >= 0 && at < bytes.length);
      sites.push({offset:start + delta + at, address:ptr + 8*(4*i+j)});
    }
    delta += bytes.length;
  }
  return instrumentSites({...fragment, sites:sites.sort((a,b) => a.offset - b.offset)});
}

export async function checkLeaf({core, pc, asm, bigEndian, fprf, snapshot, translate, census,
    identity, regionHash, assembleRegion, coreAssembleOptions, claimEntries}) {
  const m = core.module;
  const {assemble} = coreAssembleOptions(m);
  assert.ok(assemble.chain);
  const [first, second, other, outer, leaf, spare, exit] =
    Array.from({length:7}, (_,i) => pc + 64*(i+1));
  const next = pc + 12, store = pc + 20;
  const wrapper = (at,target) => [asm.addi(11,11,1), asm.bl(at+4,target),
    asm.addi(11,11,2), asm.b(at+12,exit)];
  const mtlr6 = 0x7cc803a6, blrl = 0x4e800021, stw = 0x90850000; // stw r4,0(r5)
  const programs = [
    [pc, [asm.addi(7,7,1), mtlr6, blrl, asm.addi(4,7,1), asm.bctrl(), stw, asm.b(pc+24,exit)]],
    [first, wrapper(first,pc)], [second, wrapper(second,next)],
    [other, [asm.addi(7,7,4), asm.blr()]], [outer, wrapper(outer,first)],
    [leaf, [asm.blr()]], [spare, [asm.addi(8,8,1), asm.b(spare+4,exit)]]
  ];
  const jobs = [];
  for (const [entry,words] of programs) {
    const job = await translate(words, {entry});
    assert.ok(job.fragment && job.packet);
    jobs.push(job);
  }
  const owners = [owner(jobs[0]), owner(jobs[5])];
  assert.deepEqual(owners[0].entries, [pc,next,store]);
  assert.deepEqual(owners[1].entries, [leaf]);
  const edges = [0,1].map(block => ({block,target:1}));
  const config = {owners, edges, recipe:hash(JSON.stringify({owners,edges}))};
  const image = {id:'fixture', functions:jobs.map(({entry,ranges,hash:source},i) =>
    ({entry, ranges, hash:source, sha256:hash(bigEndian(programs[i][1]))}))};
  const host = {identity, regionHash, readWords:(entry,n) => readWords(core,entry,n)};
  const ptr = m._malloc(64) >>> 0;
  assert.ok(ptr && ptr % 8 === 0);
  const counts = () => new BigUint64Array(m.HEAPU8.buffer,ptr,8);
  const expectedRam = new Uint8Array(core.ram().length);
  let comparisons = 0, invalidations = 0;

  function queue({unit,members}) {
    core.queueRegion(unit.bytes, unit.entries.map(([entry]) => entry),
      members.map(({ranges,hash}) => ({ranges,hash})), members[0].fragment.layout);
    core.serviceRegions();
  }

  async function compile(pass, mark, {placed = false,batch = false}) {
    const control = pass !== 'leafInline', original = pass === 'leafOriginal';
    const compiler = leafCompiler(census,null,host,config,pass,control,{placed});
    const groups = placed ? [[6],[4,5,2,0,3,1]] : [[0,1,2,3,4],[5,6]];
    compiler.group(image,groups);
    assert.deepEqual(groups, placed ? [[6],[4,5,2,0,3,1]] :
      original ? [[0,1,2,3,4],[5,6]] : [[0,1,2,3,4,5],[6]]);
    const bridge = placed && await placedOracle({m,host,census,analysis:null,config,
      callCompiler:leafCompiler,pass,control,fprf,marked:mark,batch,groups,image,jobs,programs,translate});
    const primary = new WeakMap();
    for (const [i,job] of jobs.entries()) {
      const {entry,hash,ranges,fragment} = job;
      const compile = compiler.bind(job,programs[i][1]);
      primary.set(fragment.code,{entry,hash,end:ranges[0][1],compile});
    }
    const units = groups.map(indices => {
      const members = indices.map(i => jobs[i]);
      const fragments = claimEntries(members.map(job => job.fragment));
      const before = structuredClone(fragments);
      const lowered = bridge ? bridge.lower(fragments) : fragments;
      const unchanged = structuredClone(lowered);
      compiler.prepare(fragments,primary,true,lowered);
      let bodies = fragments.map((f,i) => {
        if (control) return lowered[i];
        const result = compiler.take(f);
        if (f.entry !== pc) {
          assert.equal(result,null);
          return lowered[i];
        }
        assert.equal(result.edits.length,2);
        verifyEdit(lowered[i],result);
        return mark ? counted(result,ptr) : result.fragment;
      });
      if (bridge) bodies = bridge.rewrite(fragments,lowered,bodies);
      assert.deepEqual(fragments,before);
      assert.deepEqual(lowered,unchanged);
      const unit = assembleRegion(bodies,{...assemble,fragmentEntries:true});
      assert.deepEqual([unit.hintsConflicting,unit.hintsDropped],[0,0]);
      const entries = fragments.flatMap((f,i) => f.entries.map(entry => [entry,i]));
      assert.deepEqual(unit.entries,entries.sort(([a],[b]) => a-b));
      return {unit,members};
    });
    const report = await compiler.report();
    if (bridge) await bridge.report(report);
    return units;
  }

  const zero = [0,0,0,0], flat = [1,0,0,1], nested = [1,1,0,0], spent = [1,0,1,0];
  async function check(pass, mark = false, options = {}) {
    const original = pass === 'leafOriginal';
    const units = await compile(pass, mark, options);
    const state = new Uint32Array(248);
    state[4] = 0x12345678;
    state[5] = 0x80100000;
    state[7] = 41;
    state[32] = 0x5aa5ba97;
    state[34] = exit + 3;
    state[37] = 0x2032;
    state[176] = 0xa5a5a5a5;
    const reset = (entry,budget) => {
      core.loadState(state,entry);
      core.setDowncount(budget);
      counts().fill(0n);
    };

    function run(steps,end,firstHit,secondHit,chains,
        {entry = pc, budget = 32, lr = leaf, ctr = leaf, depth = 0, mismatch = false, so = false} = {}) {
      const label = [pass,mark,options.placed,options.batch,entry,steps,budget,lr,ctr,so].join(' ');
      state[6] = lr;
      state[35] = ctr;
      state[33] = so ? 0xe0000000 : 0x60000000;
      reset(entry,budget);
      for (let i = 0; i < steps; ++i) assert.equal(core.interpretOne(),0,label);
      assert.equal(core.pc(),end,label);
      const expected = snapshot();
      expectedRam.set(core.ram());
      reset(entry,budget);
      // Confirm loadState undid the interpreter's continuation store.
      if (steps === 9 && end === exit) {
        const offset = state[5] & 0x01ffffff;
        assert.notDeepEqual(core.ram().subarray(offset,offset+4),expectedRam.subarray(offset,offset+4),label);
      }
      const stats = m._DolphinWeb_RegionCallStats(1) >>> 0;
      const before = core.regionChainStats().chained;
      assert.equal(core.dispatchRegion(),Number(!so),label);
      assert.equal(core.regionChainStats().chained - before,original ? chains : Number(mismatch),label);
      assert.deepEqual(snapshot(),expected,label);
      assert.equal(Buffer.compare(core.ram(),expectedRam),0,label);
      assert.equal(m._DolphinWeb_RegionCallDepthForTest(-1),0,label);
      assert.deepEqual(Array.from(new Uint32Array(m.HEAPU8.buffer,stats,6)),
        [depth,0,mismatch ? depth : 0,Number(mismatch),0,depth],label);
      assert.deepEqual(Array.from(counts(),Number),mark ? [...firstHit,...secondHit] : [...zero,...zero],label);
      ++comparisons;
    }

    assert.equal(core.regionCount(),0);
    core.setRegionsEnabled(true);
    core.setRegionChaining(true);
    try {
      units.forEach(queue);
      const entries = units.flatMap(({unit}) => unit.entries);
      assert.equal(core.regionCount(),entries.length);
      for (let low = 0; low < 4; ++low) run(9,exit,flat,flat,4,{lr:leaf+low,ctr:leaf+3-low});
      // The first call costs four cycles including mtlr. Each blr
      // costs one. Exhaustion must precede dispatch or nested unwind.
      for (const budget of [1,3,4]) run(3,leaf,zero,zero,0,{budget});
      run(4,next,spent,zero,1,{budget:5});
      for (const budget of [6,7]) run(6,leaf,flat,zero,2,{budget});
      run(7,store,flat,spent,3,{budget:8});
      for (const budget of [9,10]) run(9,exit,flat,flat,4,{budget});
      run(3,exit,zero,zero,0,{lr:exit});
      run(6,exit,flat,zero,2,{ctr:exit});
      run(10,exit,zero,flat,2,{lr:other+3});
      run(10,exit,flat,zero,2,{ctr:other+1});
      run(8,exit,zero,flat,2,{lr:next});
      run(5,exit,zero,flat,2,{entry:next});
      run(2,exit,zero,zero,0,{entry:store});
      run(1,exit,zero,zero,0,{entry:leaf});
      run(0,pc,zero,zero,0,{so:true});
      // A pending direct call expects its own continuation. The
      // leaf must unwind through every frame. guest_continuation
      // then performs one lookup and resumes at depth zero, even in
      // the joint module. A bypass would lose that lookup and change
      // the counters despite reaching the same final guest PC.
      run(11,exit,nested,flat,4,{entry:first,depth:1,mismatch:true});
      run(7,exit,zero,nested,2,{entry:second,depth:1,mismatch:true});
      run(13,exit,nested,flat,4,{entry:outer,depth:2,mismatch:true});
      run(6,next,spent,zero,1,{entry:first,depth:1,budget:7});
      run(5,store,zero,spent,1,{entry:second,depth:1,budget:5});
      run(12,exit,zero,flat,3,{entry:first,depth:1,lr:other,mismatch:true});

      if (!mark) return;
      const joint = units.find(u => u.members.some(j => j.entry === pc));
      const remaining = units.find(u => u !== joint);
      const changes = [[leaf,asm.b(leaf,exit)],[pc,asm.addi(7,7,2)]];
      if (options.placed) changes.push([other,asm.nop()]);
      for (const [at,changed] of changes) {
        const saved = readWords(core,at,1);
        core.load(at,bigEndian([changed]));
        core.invalidate(at,4);
        // Enter through the unaffected member first. Check stale
        // bytes again if a queued compilation arrives after the edit.
        for (const late of [false,true]) {
          if (late) queue(joint);
          const targets = joint.unit.entries.map(([entry]) => entry);
          for (const entry of [...targets.filter(entry => entry !== at),at]) {
            reset(entry,32);
            const before = snapshot();
            expectedRam.set(core.ram());
            assert.equal(core.dispatchRegion(),0);
            assert.deepEqual(snapshot(),before);
            assert.equal(Buffer.compare(core.ram(),expectedRam),0);
            assert.deepEqual(Array.from(counts(),Number),[...zero,...zero]);
          }
          assert.equal(core.regionCount(),remaining.unit.entries.length);
        }
        core.load(at,bigEndian(saved));
        queue(joint);
        assert.equal(core.regionCount(),entries.length);
        run(9,exit,flat,flat,0);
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
    await check('leafOriginal');
    await check('leafJoint');
    await check('leafInline');
    await check('leafInline',true);
    for (const batch of [false,true]) {
      const options = {placed:true,batch};
      await check('leafJoint',false,options);
      await check('leafInline',false,options);
      await check('leafInline',true,options);
    }
    console.log('Dolphin installed return-leaf comparisons', {fprf, comparisons, invalidations});
  } finally {
    m._free(ptr);
  }
}
