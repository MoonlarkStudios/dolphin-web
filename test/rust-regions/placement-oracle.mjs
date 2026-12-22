// SPDX-License-Identifier: GPL-2.0-or-later
// Apply the same Rust policy to synthetic transfer fixtures. Install through
// the real queue, including late submissions after code invalidation.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {instrumentSites} from '../gpr-traffic/emit.js';
import {readWords} from './direct-oracle.mjs';
import {BatchPipeline, stages} from './pipeline.js';
import {placement} from './placement.js';
import {placementProof} from './placement-proof.js';

const binary = new URL('../../compiler/target/wasm32-unknown-unknown/release/region_placement.wasm',import.meta.url);
const compiler = new WebAssembly.Module(readFileSync(binary));
const worker = new WebAssembly.Module(readFileSync(new URL('region_worker.wasm',binary)));
const arc = (from,to,transfers,kind = 'direct') => ({from,to,transfers,kind});

// Keep the original translation proof independent of the optional passes.
// Compare actual post-batch bodies and relocations, including the final
// probe coordinates, in owner order before assembly can rebind any calls.
async function layouts({core,bigEndian},groups,edges) {
  const jobs = groups.flat();
  const functions = jobs.map(({entry,ranges,hash}) => ({
    entry,ranges,hash,sha256:createHash('sha256').update(
      bigEndian(readWords(core,entry,(ranges[0][1]-entry)/4))).digest('hex')
  }));
  const owners = groups.flatMap((members,group) =>
    members.map(({entry,fragment}) => ({entry,entries:fragment.entries,group,cpuUs:10})));
  const original = structuredClone(jobs.map(j => j.fragment));
  const result = [];
  let control;
  for (const apply of [false,true]) {
    const policy = new WebAssembly.Instance(compiler).exports;
    const experiment = placement({owners,edges},apply,policy,placementProof());
    const order = groups.map(group => group.map(j => jobs.indexOf(j)));
    experiment.group({id:0,functions},order);
    const edits = new Map();
    const batch = new BatchPipeline(worker,(fragment,offset,pass) => {
      assert.ok(!edits.has(fragment.entry));
      edits.set(fragment.entry,{offset,pass});
      return fragment;
    });
    const units = order.map(indices => {
      const members = indices.map(i => functions[i]);
      const fragments = indices.map(i => jobs[i].fragment);
      experiment.capture({module:0,members},{fragments,refused:[]},fragments);
      const lowered = fragments.map(f => batch.lower(f));
      return {members,fragments,lowered};
    });
    const {plan,proof} = await experiment.report();
    const totals = batch.report();
    assert.equal(totals.fragments,jobs.length);
    assert.equal(totals.changed,edits.size);
    assert.ok(totals.changed > 0);
    const lowered = units.flatMap(u => u.lowered).sort((a,b) => a.entry-b.entry);
    const receipt = {plan,proof,totals,lowered,edits};
    if (!apply) control = structuredClone(receipt);
    else assert.deepEqual(receipt,control);
    assert.deepEqual(jobs.map(j => j.fragment),original);
    result.push({apply,plan,units,edits,totals});
  }
  return result;
}

function installed({core,assemble,assembleRegion},layout,mode,check) {
  const units = layout.units.map(({members,fragments,lowered}) => {
    const bodies = mode === 'original' ? fragments : mode === 'batch' ? lowered : lowered.map(mode);
    const module = assembleRegion(bodies,{...assemble,fragmentEntries:true});
    const entries = module.entries.map(([entry]) => entry);
    // Discovery can visit a forward target before the fallthrough. The
    // assembler sorts by PC, retaining the input fragment index as owner.
    const expected = fragments.flatMap((f,i) => f.entries.map(pc => [pc,i]));
    assert.deepEqual(module.entries,expected.sort(([a],[b]) => a-b));
    assert.deepEqual([module.hintsDropped,module.hintsConflicting],[0,0]);
    return {members,entries,bytes:module.bytes,layout:fragments[0].layout};
  });
  function queue({bytes,entries,members,layout}) {
    core.queueRegion(bytes,entries,members,layout);
    core.serviceRegions();
  }
  const count = units.flatMap(u => u.entries).length;
  assert.equal(core.regionCount(),0);
  core.setRegionsEnabled(true);
  core.setRegionChaining(true);
  try {
    units.forEach(queue);
    assert.equal(core.regionCount(),count);
    check({units,count,queue});
  } finally {
    core.setRegionChaining(false);
    core.setRegionsEnabled(false);
    core.module._DolphinWeb_AotForgetRegionsForTest();
    assert.equal(core.regionCount(),0);
  }
}

function invalidate({core,bigEndian,asm},{units,count,queue},moved,restored) {
  for (const entry of moved) {
    const unit = units.find(u => u.members.some(m => m.entry === entry));
    const saved = readWords(core,entry,1);
    core.load(entry,bigEndian([asm.addi(7,7,27)]));
    core.invalidate(entry,4);
    try {
      for (const late of [false,true]) {
        if (late) queue(unit);
        for (const at of unit.entries) {
          const state = new Uint32Array(248);
          state[37] = 0x2032;
          core.loadState(state,at);
          core.setDowncount(32);
          assert.equal(core.dispatchRegion(),0);
        }
        assert.equal(core.regionCount(),count-unit.entries.length);
      }
    } finally {
      core.load(entry,bigEndian(saved));
    }
    queue(unit);
    assert.equal(core.regionCount(),count);
    restored();
  }
}

// The batch reports a probe for the last successful pass only. Give each
// pass its own final site. The sparse caller also exercises all five passes
// in succession. Both loop fixtures use CTR = 3 and take two backedges.
async function checkStages(context) {
  const {core,asm,translate,groups,store,leaf,exit,run} = context;
  const guard = store+64, branch = guard+64, repeat = branch+64, table = repeat+64;
  const far = table+512;
  const lfs = 0xc0250000; // lfs f1,0(r5)
  const tail = at => [asm.bl(at,leaf),asm.b(at+4,exit)];
  const loop = at => [lfs,asm.addi(4,4,-3),asm.bc(16,0,at+8,at),...tail(at+12)];
  const sparse = [];
  for (let i = 0; i < 7; ++i)
    sparse.push(asm.addi(3,3,-1-i),asm.beq(table+8*i+4,far));
  sparse.push(...loop(table+56));
  while (sparse.length < 128) sparse.push(0);
  sparse.push(...tail(far));
  const callers = [
    [guard,[lfs,...tail(guard+4)],'guards',5,1],
    [branch,[asm.addi(7,7,1),asm.beq(branch+4,branch+16),...tail(branch+8),
      ...tail(branch+16)],'branches',6,1],
    [repeat,loop(repeat),'repeat',13,2],
    [table,sparse,'tables',27,1]
  ];
  const jobs = [[groups.flat().find(j => j.entry === leaf)]];
  for (const [entry,words] of callers)
    jobs.push([await translate(words.map(w => w >>> 0),{entry})]);
  const edges = callers.map(([entry]) => arc(entry,leaf,500000));
  const address = core.module._malloc(stages.length*8) >>> 0;
  assert.ok(address && address%8 === 0);
  const counts = () => new BigUint64Array(core.module.HEAPU8.buffer,address,stages.length);
  try {
    for (const layout of await layouts(context,jobs,edges)) {
      const {apply,edits,plan,totals} = layout;
      assert.deepEqual([plan.clusters,plan.moved,plan.gained],[1,5,2000000]);
      assert.equal(edits.get(leaf).pass,'registers');
      for (const [entry,,pass] of callers) assert.equal(edits.get(entry).pass,pass);
      assert.deepEqual(totals.stages.map(s => s.changed),[3,4,2,2,1]);
      function mark(f) {
        const {offset,pass} = edits.get(f.entry);
        const edge = pass === 'repeat' && f.code[offset] === 0x0d;
        return instrumentSites({...f,sites:[{offset,edge,address:address+8*stages.indexOf(pass)}]});
      }
      for (const mode of ['original','batch',mark]) installed(context,layout,mode,() => {
        for (const [entry,,pass,steps,hits] of callers) {
          counts().fill(0n);
          run(entry,steps,Number(!apply),{target:0});
          const expected = stages.map(stage => stage === 'registers' ? 1n : stage === pass ? BigInt(hits) : 0n);
          assert.deepEqual([...counts()],mode === mark ? expected : stages.map(() => 0n),pass);
        }
      });
    }
  } finally {
    core.module._free(address);
  }
}

export async function checkPlacement(context) {
  const {core,run,groups,local,leaf,external,outer,middle,unwind,indirect,guarded,store} = context;
  const edges = [arc(external,leaf,900000),arc(local,leaf,1000),arc(indirect,leaf,500000,'indirect'),
    arc(store,leaf,400000),arc(outer,middle,600000),arc(middle,unwind,550000)];
  const moved = [external,leaf,indirect,store,outer,middle,unwind];
  for (const layout of await layouts(context,groups,edges)) {
    const {plan,apply} = layout;
    assert.equal(plan.clusters,2);
    assert.equal(plan.moved,7);
    assert.equal(plan.gained,2450000);
    assert.equal(plan.lost,1000);
    assert.equal(plan.indirectGained,500000);
    if (apply) assert.deepEqual(layout.units.slice(-2).flatMap(u => u.members.map(m => m.entry)).sort(),
      [...moved].sort());
    const crossing = Number(!apply);
    for (const mode of ['original','batch']) installed(context,layout,mode,queue => {
      run(local,6,Number(apply));
      run(external,6,crossing);
      run(external,6,crossing);
      run(external,2,0,{budget:2});
      run(external,4,crossing,{budget:3});
      run(external+8,2,0);
      run(store,6,crossing,{memory:true});
      run(outer,8,2*crossing,{target:middle+8});
      run(outer,8,2*crossing,{target:outer+8});
      run(indirect,6,2*crossing,{target:leaf});
      run(guarded,4,1,{fp:false});
      core.setRegionChaining(false);
      run(external,apply ? 6 : 2,0);
      core.setRegionChaining(true);
      invalidate(context,queue,moved,() => run(external,6,crossing));
    });
  }
  await checkStages(context);
}
