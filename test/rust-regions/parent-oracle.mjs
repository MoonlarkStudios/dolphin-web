// SPDX-License-Identifier: GPL-2.0-or-later
// Synthetic three-owner dispatch. Each arm installs the same guest entries
// in the real core and runs against independently stepped PowerPC state.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {instrumentSites} from '../gpr-traffic/emit.js';
import {callInitial, callProgram} from './call-region-oracle.mjs';
import {readWords} from './direct-oracle.mjs';
import {installRam} from './expressions.js';
import {placedOracle, recipeOwner} from './leaf-oracle.mjs';
import {parentCompiler, parentExitSites} from './parent-region.js';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const ram = 0x80100000, uncached = 0xc0100000;
const none = [0,0,0,0], refused = [0,0,0,1];
const equal = [1,0,1,0], unequal = [1,1,1,0];
const controls = ['parentOriginal','parentJoint','parentTriple'];
const inlined = ['parentInline','parentFrame'];

// The inlined region adds two local groups before the old function body.
// Its refusal marker belongs to the retained, original branch.
function verifyEdit(owner, {fragment,edits}, ptr) {
  assert.equal(edits.length,1);
  const [{pc,start,end,bytes,markers}] = edits;
  assert.equal(pc,owner.entry);
  assert.equal(start,end);
  assert.equal(fragment.code.length,owner.code.length + 4 + bytes.length);
  assert.equal(fragment.code[0],owner.code[0]+2);
  assert.deepEqual(fragment.code.subarray(1,19),owner.code.subarray(1,19));
  assert.deepEqual(fragment.code.subarray(19,23),Uint8Array.of(46,0x7f,1,0x7e));
  assert.deepEqual(fragment.code.subarray(23,start),owner.code.subarray(19,start-4));
  assert.deepEqual(fragment.code.subarray(start+bytes.length),owner.code.subarray(start-4));
  assert.equal(owner.code[start-4],0x0c);
  const relocs = fragment.relocs.filter(r => r.offset >= start && r.offset < start+bytes.length);
  assert.equal(relocs.length,1);
  const expected = bytes.slice();
  const at = relocs[0].offset - start;
  assert.deepEqual(expected.subarray(at,at+5),Uint8Array.of(128,128,128,128,0));
  const heap = installRam(expected,at,owner.heapBases[0]);
  assert.deepEqual(relocs[0],{...heap,offset:start+at});
  const moved = owner.relocs.map(r =>
    ({...r,offset:r.offset+4+(r.offset >= start-4 ? bytes.length : 0)}));
  assert.deepEqual(fragment,{...owner,code:fragment.code,relocs:[...moved,relocs[0]]});
  assert.deepEqual(fragment.code.subarray(start,start+bytes.length),expected);
  assert.equal(markers.length,4);
  assert.ok(markers.every((n,i) => Number.isInteger(n) && n > (markers[i-1] ?? 0)));
  assert.equal(markers[3],bytes.length);
  return markers.map((at,i) => ({offset:start+at,address:ptr+8*i}));
}

export async function checkParent({core, asm, bigEndian, fprf, snapshot, translate, census, worker,
    identity, regionHash, assembleRegion, assembleSplit, coreAssembleOptions, claimEntries, cppRegion}) {
  const m = core.module;
  const {assemble} = coreAssembleOptions(m);
  assert.ok(assemble.chain);
  const [middle,leafWords] = callProgram(asm);
  // stw saves the parent's LR. Make that word identical to the first
  // instruction of the leaf to test code alias refusal without changing
  // the instruction that the interpreter will fetch afterwards.
  const next = leafWords[0], parent = next-8;
  const caller = parent+128, leaf = parent+256, outer = parent+384, exit = parent+512;
  const resume = caller+36, second = leaf+16;
  const host = {identity,regionHash,readWords:(entry,n) => readWords(core,entry,n)};
  const ptr = m._malloc(56) >>> 0;
  assert.ok(ptr && ptr % 8 === 0);
  const counters = () => new BigUint64Array(m.HEAPU8.buffer,ptr,7);
  const expectedRam = new Uint8Array(core.ram().length);
  let comparisons = 0, invalidations = 0, decisions = 0, publications = 0;

  async function fixture({redirect = false, helper = false}) {
    // r3 is dirty at the parent call. Its new value supplies the inner
    // table. The continuation observes r7 from either path through the leaf.
    const stw = 0x90e90000; // stw r7,0(r9)
    const mtlr10 = 0x7d4803a6;
    const mfmsr = (31 << 26) | (5 << 21) | (83 << 1); // traps in user mode
    const programs = [
      [parent,[asm.addi(3,3,4),asm.bctrl(),helper ? mfmsr : stw,asm.addi(8,7,3),asm.b(next+8,exit)]],
      [caller,redirect ? middle.with(10,mtlr10) : middle],
      [leaf,leafWords],
      [outer,[asm.addi(11,11,1),asm.bl(outer+4,parent),asm.addi(11,11,2),asm.b(outer+12,exit)]]
    ];
    const jobs = [];
    for (const [entry,words] of programs) {
      const job = await translate(words,{entry});
      assert.ok(job.fragment && job.packet);
      jobs.push(job);
    }
    const owners = jobs.slice(0,3).map(recipeOwner);
    assert.deepEqual(owners.map(o => o.entries),[[parent,next],[caller,resume],[leaf,second]]);
    const edges = [{block:0,target:1}];
    const config = {owners,edges,recipe:hash(JSON.stringify({owners,edges}))};
    const image = {id:'fixture',functions:jobs.map(({entry,ranges,hash:source},i) =>
      ({entry,ranges,hash:source,sha256:hash(bigEndian(programs[i][1]))}))};
    return {jobs,programs,config,image,redirect,helper};
  }

  async function compile({jobs,programs,config,image}, pass, marked, {placed = false,batch = false} = {}) {
    const control = controls.includes(pass);
    const live = pass === 'parentLive';
    const compiler = parentCompiler(census,worker,host,config,pass,control,{placed});
    const groups = placed ? [[2,3,0,1]] : [[0],[1],[2],[3]];
    compiler.group(image,groups);
    assert.deepEqual(groups,placed ? [[2,3,0,1]] : pass === 'parentOriginal' ? [[0],[1],[2],[3]] :
      pass === 'parentJoint' || live ? [[0],[3],[1,2]] : [[3],[0,1,2]]);
    const bridge = placed && await placedOracle({m,host,census,analysis:worker,config,
      callCompiler:parentCompiler,pass,control,fprf,marked,batch,groups,image,jobs,programs,translate});
    const primary = new WeakMap();
    for (const [i,job] of jobs.entries()) {
      const {entry,hash,ranges,fragment} = job;
      const compile = compiler.bind(job,programs[i][1]);
      primary.set(fragment.code,{entry,hash,end:ranges[0][1],compile});
    }
    let decision;
    const units = groups.map(indices => {
      const members = indices.map(i => jobs[i]);
      const fragments = claimEntries(members.map(j => j.fragment));
      const before = structuredClone(fragments);
      const lowered = bridge ? bridge.lower(fragments) : fragments;
      const unchanged = structuredClone(lowered);
      compiler.prepare(fragments,primary,true,lowered);
      let bodies = fragments.map((f,i) => {
        if (control) return lowered[i];
        const result = compiler.take(f);
        if (live && f.entry === caller) {
          assert.deepEqual(result.fragment.cold,{code:f.code,relocs:f.relocs});
          return result.fragment;
        }
        if (live) {
          assert.equal(result,null);
          return f;
        }
        if (f.entry !== parent) {
          assert.equal(result,null);
          return lowered[i];
        }
        const sites = verifyEdit(lowered[i],result,ptr);
        if (!marked) return result.fragment;
        const exits = parentExitSites(result,ptr);
        decision = {original:lowered[i],edited:result.fragment,start:result.edits[0].start,sites,exits};
        const all = [...sites,...exits].sort((a,b) => a.offset-b.offset);
        return instrumentSites({...result.fragment,sites:all});
      });
      if (bridge) bodies = bridge.rewrite(fragments,lowered,bodies);
      assert.deepEqual(fragments,before);
      assert.deepEqual(lowered,unchanged);
      const unit = (live ? assembleSplit : assembleRegion)(bodies,{...assemble,fragmentEntries:true});
      assert.deepEqual([unit.hintsDropped,unit.hintsConflicting],[0,0]);
      const entries = fragments.flatMap((f,i) => f.entries.map(entry => [entry,i]));
      assert.deepEqual(unit.entries,entries.sort(([a],[b]) => a-b));
      return {unit,members};
    });
    const report = await compiler.report();
    if (bridge) await bridge.report(report);
    return {units,decision};
  }

  function queue({unit,members}) {
    core.queueRegion(unit.bytes,unit.entries.map(([entry]) => entry),
      members.map(({ranges,hash}) => ({ranges,hash})),unit.layout);
    core.serviceRegions();
  }

  function input({entry = parent, ctr = caller, target = leaf, lr = exit, final = next, ...rest}) {
    const state = callInitial(target,lr,rest);
    if (entry === parent || entry === outer) state[3] -= 4;
    if (entry === leaf) state[3] = ram+64;
    state[9] = ram+228;
    state[10] = final;
    state[35] = ctr;
    return state;
  }

  // Stop before either guard outcome. Check for speculative stores or
  // register publication that the subsequent C++ path could overwrite.
  // Invalid addresses never reach an actual helper or MMIO access.
  function checkDecision({original,edited,start,sites}) {
    const stop = (f,sites) => cppRegion(instrumentSites({...f,sites},
      {emit:site => [0x41,Number(site === sites[1]),0x0f]}));
    const control = stop(original,[{offset:start-4}]);
    const guarded = stop(edited,[sites[0],sites[3]]);
    const end = 0x80000000+core.ram().length;
    for (const [reject,options] of [
      [0,{}],[0,{sp:end-8}],[0,{a:uncached+196}],
      [1,{sp:end-4}],[1,{sp:0x80000000+28}],[1,{sp:parent+32}],[1,{sp:parent-4}],
      [1,{sp:next+4}],[1,{sp:caller-4}],[1,{sp:leaf-4}],[1,{sp:leaf+52}],
      [1,{a:end}],[1,{b:0xcc000000}],[1,{target:exit}],[1,{ctr:exit}],
      [1,{pending:8}],[1,{pending:32}],[1,{pending:128}],[1,{msr:0x2022}]
    ]) {
      const reset = () => {
        core.loadState(input(options),parent);
        core.setDowncount(32);
      };
      reset();
      assert.equal(core.runRegion(control),0);
      const reference = snapshot();
      expectedRam.set(core.ram());
      reset();
      assert.equal(core.runRegion(guarded),reject);
      assert.deepEqual(snapshot(),reference);
      assert.equal(Buffer.compare(core.ram(),expectedRam),0);
      ++decisions;
    }
  }

  // Stop after the inner restore but before the first outgoing br_if,
  // then again after the original C++ flush just before the system call.
  // The trap itself sets PC, so checking only its result could hide a
  // stale frame. Both stops must already see the other guest effects.
  function checkPublication({edited,exits}, pass) {
    const imports = edited.relocs.filter(r => r.kind === 'import' && r.name === 'system');
    assert.equal(imports.length,1);
    const call = imports[0].offset-1;
    assert.ok(call > exits[2].offset && edited.code[call] === 0x10);
    const stop = offset => cppRegion(instrumentSites({...edited,sites:[{offset}]},
      {emit:() => [0x41,1,0x0f]}));
    const branch = stop(exits[0].offset), system = stop(call);
    for (const same of [false,true]) {
      const state = input({msr:0x6032,...(same && {x:0,y:0})});
      const reset = () => {
        core.loadState(state,parent);
        core.setDowncount(32);
      };
      reset();
      const initial = snapshot();
      for (let i = 0; i < (same ? 19 : 21); ++i) assert.equal(core.interpretOne(),0);
      const reference = snapshot();
      assert.equal(reference[47],next);
      expectedRam.set(core.ram());
      for (const handle of [branch,system]) {
        reset();
        const expected = reference.slice();
        if (handle === branch && pass === 'parentFrame') {
          for (const index of [47,248,249]) { // PC, NPC, downcount
            assert.notEqual(reference[index],initial[index]);
            expected[index] = initial[index];
          }
        }
        assert.equal(core.runRegion(handle),1);
        assert.deepEqual(snapshot(),expected,pass);
        assert.equal(Buffer.compare(core.ram(),expectedRam),0);
        ++publications;
      }
    }
  }

  async function check(f,pass,marked,placement = {}) {
    const {redirect,helper} = f;
    const {units,decision} = await compile(f,pass,marked,placement);
    const code = core.ram().subarray((parent&0x01ffffff)-40,(outer&0x01ffffff)+64);
    const saved = code.slice();
    const reset = (entry,state,budget) => {
      code.set(saved);
      core.loadState(state,entry);
      core.setDowncount(budget);
      counters().fill(0n);
    };

    function run(steps,end,counts,options = {}) {
      const {entry = parent, budget = 32, unwind = false, full = false, trap = false} = options;
      const label = [pass,marked,placement.placed,placement.batch,redirect,helper,comparisons,entry,budget].join(' ');
      const state = input(options);
      reset(entry,state,budget);
      for (let i = 0; i < steps; ++i)
        assert.equal(core.interpretOne(),Number(trap && i+1 === steps),label);
      assert.equal(core.pc(),end,label);
      const reference = snapshot();
      if (trap) assert.equal(reference[240],next,'SRR0 '+label);
      expectedRam.set(core.ram());
      reset(entry,state,budget);
      // All three stores must be observable again in the compiled run.
      if (full) {
        for (const addr of [state[1]-32,state[1]+4,state[9]]) {
          const offset = addr & 0x01ffffff;
          assert.notDeepEqual(core.ram().subarray(offset,offset+4),expectedRam.subarray(offset,offset+4),label);
        }
      }
      const stats = m._DolphinWeb_RegionCallStats(1) >>> 0;
      const chains = core.regionChainStats().chained;
      assert.equal(core.dispatchRegion(),Number(steps !== 0),label);
      assert.deepEqual(snapshot(),reference,label);
      assert.equal(Buffer.compare(core.ram(),expectedRam),0,'MEM1 '+label);
      assert.equal(m._DolphinWeb_RegionCallDepthForTest(-1),0,label);
      const nested = Number(entry === outer && budget > 2);
      assert.deepEqual(Array.from(new Uint32Array(m.HEAPU8.buffer,stats,6)),
        [nested,0,Number(unwind),Number(unwind),0,nested],label);
      // Budget exhaustion precedes a destination mismatch. Derive
      // both from guest cycle costs, before the parent continuation.
      const spent = counts[0] && budget <= 21+2*counts[1];
      const wrong = redirect && ((options.final & ~3) >>> 0) !== next;
      const outcomes = !counts[0] ? [0,0,0] : spent ? [1,0,0] :
        wrong ? [0,1,0] : [0,0,1];
      assert.deepEqual(Array.from(counters(),Number),
        marked ? [...counts,...outcomes] : [0,0,0,0,0,0,0],label);
      if (full) {
        const crossings = pass === 'parentOriginal' ? 4 :
          ['parentJoint','parentLive'].includes(pass) ? 2 : 0;
        assert.equal(core.regionChainStats().chained-chains,crossings,label);
      }
      ++comparisons;
    }

    assert.equal(core.regionCount(),0);
    core.setRegionsEnabled(true);
    core.setRegionChaining(true);
    try {
      units.forEach(queue);
      assert.equal(core.regionCount(),8);
      if (helper) {
        // In user mode the first instruction after the fused return must
        // trap with exactly one cycle left, and never run on exhaustion.
        for (const same of [false,true]) {
          const spent = same ? 21 : 23, steps = same ? 19 : 21;
          const counts = same ? equal : unequal;
          const user = {msr:0x6032,...(same && {x:0,y:0})};
          run(steps,next,counts,{...user,budget:spent});
          run(steps+1,0x700,counts,{...user,budget:spent+1,trap:true});
        }
        run(24,exit,unequal);
        run(1,0x700,none,{entry:next,msr:0x6032,trap:true});
        if (marked) checkPublication(decision,pass);
        return;
      }
      if (redirect) {
        // mtlr r10 restores an arbitrary return address. A committed
        // path must use the dispatcher on a wrong PC, even when it
        // reaches another mapped entry. Never replay the caller.
        run(21,exit,unequal,{final:exit+3});
        run(23,exit,unequal,{final:outer+9});
        run(21,outer+8,unequal,{final:outer+8,budget:23});
        run(19,exit,equal,{final:exit,x:0,y:0});
        run(24,exit,unequal,{final:next+3});
        return;
      }
      // Parent prefix costs 2, caller 10, leaf 4 or 6, restore 5,
      // parent continuation 3. Admission needs >16 cycles after the
      // parent regardless of which side of the compare will execute.
      for (const budget of [1,2,3,11,12,13,15,16,17,18,19,20,21,22,23,24,26]) {
        for (const same of [true,false]) {
          const counts = budget <= 2 ? none : budget <= 18 ? refused : same ? equal : unequal;
          const [steps,end] = budget <= 2 ? [2,caller] : budget <= 12 ? [11,leaf] :
            budget <= 16 ? [15,same ? resume : second] : !same && budget <= 18 ? [17,resume] :
            budget <= (same ? 21 : 23) ? [same ? 19 : 21,next] : [same ? 22 : 24,exit];
          run(steps,end,counts,{budget,...(same && {x:0,y:0})});
        }
      }
      for (let low = 0; low < 4; ++low)
        run(24,exit,unequal,{ctr:caller+low,target:leaf+3-low,full:true});
      // A direct branch to the continuation bypasses the insertion.
      run(5,exit,none,{ctr:next});
      run(2,exit,refused,{ctr:exit+3});
      run(7,exit,refused,{ctr:second});
      run(6,exit,refused,{ctr:resume,sp:ram+160,lr:exit^4});
      run(11,exit,refused,{target:exit+3});
      run(20,exit,refused,{target:second+2});
      run(18,exit,refused,{target:resume});
      run(3,exit,none,{entry:next});
      run(19,exit,none,{entry:caller});
      run(4,exit,none,{entry:resume,sp:ram+160,lr:exit^4});
      run(6,exit,none,{entry:leaf});
      run(2,exit,none,{entry:second});
      run(0,parent,none,{so:true});
      run(0,parent,none,{msr:0x2022});
      run(0,parent,none,{msr:0x2033});
      for (const view of [ram,uncached]) {
        run(24,exit,unequal,{table:view+16});
        run(22,exit,equal,{a:view+80});
        run(24,exit,unequal,{a:view+160});
        run(24,exit,unequal,{b:view+196});
        run(22,exit,equal,{a:view+160,b:ram+160});
        // The pending stack stores overwrite the table's target
        // before the indirect branch. Refusal must precede both writes.
        run(11,ram+192,refused,{table:view+160});
        run(14,exit,refused,{table:view+196});
      }
      for (const options of [{a:ram+66},{b:ram+83},{table:ram+17},{sp:ram+193},
        {sp:uncached+192},{sp:parent+32},{sp:parent-4},{sp:caller-4},{sp:leaf-4}])
        run(24,exit,refused,options);

      // A real pending Wasm call must unwind before guest_continuation
      // looks up the middle caller's resume PC again at depth zero.
      run(2,parent,none,{entry:outer,budget:2});
      run(4,caller,none,{entry:outer,budget:4});
      run(13,leaf,refused,{entry:outer,budget:14});
      run(17,second,refused,{entry:outer,budget:18});
      run(19,resume,refused,{entry:outer,budget:20});
      run(23,next,refused,{entry:outer,budget:21,unwind:true});
      run(26,exit,refused,{entry:outer,unwind:true});
      run(24,exit,refused,{entry:outer,x:0,y:0,unwind:true});

      if (!marked) return;
      checkDecision(decision);
      const joint = units.find(u => u.members.some(j => j.entry === parent));
      const publicEntries = joint.unit.entries.map(([entry]) => entry);
      for (const at of placement.placed ? [parent,caller,leaf,outer] : [parent,caller,leaf]) {
        core.load(at,bigEndian([asm.nop()]));
        core.invalidate(at,4);
        for (const late of [false,true]) {
          // A completed compilation can arrive after an invalidation.
          // Try both unaffected owners before the changed member.
          if (late) queue(joint);
          for (const entry of [...publicEntries.filter(pc => pc !== at),at]) {
            core.loadState(input({entry}),entry);
            core.setDowncount(32);
            counters().fill(0n);
            const before = snapshot();
            expectedRam.set(core.ram());
            assert.equal(core.dispatchRegion(),0);
            assert.deepEqual(snapshot(),before);
            assert.equal(Buffer.compare(core.ram(),expectedRam),0);
            assert.deepEqual(Array.from(counters(),Number),[0,0,0,0,0,0,0]);
          }
          assert.equal(core.regionCount(),8-publicEntries.length);
        }
        code.set(saved);
        queue(joint);
        assert.equal(core.regionCount(),8);
        run(24,exit,unequal);
        ++invalidations;
      }
    } finally {
      code.set(saved);
      m._DolphinWeb_RegionCallStats(0);
      core.setRegionChaining(false);
      core.setRegionsEnabled(false);
      m._DolphinWeb_AotForgetRegionsForTest();
      assert.equal(core.regionCount(),0);
    }
  }

  try {
    for (const options of [{},{redirect:true},{helper:true}]) {
      const f = await fixture(options);
      for (const pass of [...controls,'parentLive',...inlined]) {
        if (fprf) await assert.rejects(compile(f,pass,false),/parent/i);
        else await check(f,pass,false);
      }
      if (!fprf) for (const pass of inlined) await check(f,pass,true);
      for (const batch of [false,true]) {
        const placement = {placed:true,batch};
        for (const pass of ['parentTriple','parentInline']) {
          if (fprf) await assert.rejects(compile(f,pass,false,placement),/parent/i);
          else await check(f,pass,false,placement);
        }
        if (!fprf) await check(f,'parentInline',true,placement);
      }
    }
    console.log('Dolphin installed parent comparisons',{fprf,comparisons,invalidations,decisions,publications});
  } finally {
    m._free(ptr);
  }
}
