// SPDX-License-Identifier: GPL-2.0-or-later
// Synthetic guests only. Install the same modules twice so both the
// unmodified assembler and the instrumented stub use real chain lookups.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {increment, instrumentFragment} from '../gpr-traffic/emit.js';
import {chainAssembler} from './chain-stub.mjs';
import {readWords} from './direct-oracle.mjs';
import {BatchPipeline} from './pipeline.js';
import {transferProbe} from './transfer-probe.js';
import {checkPlacement} from './placement-oracle.mjs';

const worker = new WebAssembly.Module(readFileSync(new URL(
  '../../compiler/target/wasm32-unknown-unknown/release/region_worker.wasm', import.meta.url)));

// Lower before the scanner sees either the group or the individual
// fragment. Keep original jobs for an independent, unmodified replay.
function lower(groups) {
  const passes = new Map();
  const batch = new BatchPipeline(worker, (fragment, offset, pass) => {
    passes.set(fragment.entry, pass);
    return fragment;
  });
  const original = structuredClone(groups.flat().map(j => j.fragment));
  const lowered = groups.map(group => group.map(job => {
    const fragment = batch.lower(job.fragment);
    assert.deepEqual(fragment.entries, job.fragment.entries);
    assert.deepEqual(fragment.relocs.map(({offset, ...r}) => r),
      job.fragment.relocs.map(({offset, ...r}) => r));
    return {...job, fragment};
  }));
  assert.deepEqual(groups.flat().map(j => j.fragment), original);
  assert.ok(passes.size && passes.size === batch.report().changed);
  return {lowered, passes};
}

function call(pc, target, local, invoked, outcomes = {}) {
  const {nested = 0} = outcomes;
  return {kind:'direct', pc, target, lr:pc + 8, local,
    invoked, outer:invoked - nested, nested, budget:0, capped:0, chained:0, refused:0,
    propagated:0, mismatched:0, resumed:0, redispatched:0, ...outcomes};
}

function chainCounts(core) {
  const {chained, outOfTime, noRegion, refused} = core.regionChainStats();
  // A stub knows only whether the chain helper returned a table slot.
  return {chained, refused:outOfTime + noRegion + refused};
}

// Reinstall with the ordinary assembler. The existing transfer probe
// describes the original branch order, so it cannot measure this change.
function checkCallOrder(normalFirst, census, m, replay, suites) {
  const cap = normalFirst(census, 'cap'), normal = normalFirst(census);
  const local = suites[0].groups[0][0].fragment;
  const call = local.relocs.find(r => r.kind === 'call');
  const jump = local.relocs.find(r => r.kind === 'jump' && r.targetPc === call.targetPc);
  const hint = local.relocs.find(r => r.kind === 'hint' && r.offset === jump.offset-22);
  assert.equal(hint.likely, false);
  for (const edit of [cap, normal]) {
    assert.equal(edit(local, local, 0), null);
    // Keep physical bytes and all other metadata intact. Neither
    // relocation identity nor the direction of a hint is in the code.
    for (const [site, changed] of [[call,{targetPc:call.targetPc+4}],
      [jump,{targetPc:jump.targetPc+4}],[hint,{likely:true}],[hint,{offset:hint.offset+1}]]) {
      const fragment = {...local,relocs:local.relocs.map(r => r === site ? {...r,...changed} : r)};
      assert.throws(() => edit(fragment, fragment),/transfer|depth-cap/i);
    }
    const stale = {...local,code:local.code.slice()};
    stale.code[call.offset+1] ^= 1;
    assert.throws(() => edit(local, stale),/transfer/i);
  }
  let sites = 0;
  function rewrite(original, units, edit) {
    return units.map((group, i) => group.map((job, j) => {
      const source = original[i][j].fragment, input = job.fragment;
      const fragment = edit(source, input);
      const targets = f => f.relocs.filter(r => r.kind === 'call').map(r => r.targetPc);
      const calls = targets(input);
      if (!calls.length) {
        assert.equal(fragment, null);
        return job;
      }
      assert.ok(fragment, 'Missed synthetic direct call');
      assert.deepEqual(fragment.entries, input.entries);
      assert.deepEqual(fragment.heapBases, input.heapBases);
      assert.equal(fragment.layout, input.layout);
      assert.equal(fragment.code.length, input.code.length);
      assert.notDeepEqual(fragment.code, input.code);
      assert.deepEqual(targets(fragment), calls);
      // In these guests, the only jumps to a callee are depth-cap tails.
      // Check physical offsets independently of relocation array order.
      for (const target of new Set(calls)) {
        const offsets = kind => fragment.relocs.filter(r => r.kind === kind && r.targetPc === target)
          .map(r => r.offset).sort((a, b) => a - b);
        const invoke = offsets('call'), jump = offsets('jump');
        assert.equal(invoke.length, jump.length);
        for (const [k, at] of invoke.entries()) assert.ok(edit === cap ? jump[k] < at : at < jump[k]);
      }
      if (edit === normal) sites += calls.length;
      return {...job, fragment};
    }));
  }
  for (const {groups, lowered, exercise, stats} of suites) {
    const prior = structuredClone([groups, lowered]);
    for (const units of [groups, lowered]) {
      const variants = [units, rewrite(groups, units, cap), rewrite(groups, units, normal)];
      for (const enabled of [false, true]) {
        let expected;
        for (const arm of variants) {
          const at = m._DolphinWeb_RegionCallStats(1) >>> 0; // reset even for the uncounted run
          try {
            assert.ok(at && at % 4 === 0);
            if (!enabled) m._DolphinWeb_RegionCallStats(0);
            const chains = replay(arm, exercise);
            expected ??= chains;
            assert.deepEqual(chains, expected);
            // Mismatched returns and capped calls count even with stats off.
            assert.deepEqual(Array.from(new Uint32Array(m.HEAPU8.buffer, at, 6)),
              enabled ? stats : [0, 0, stats[2], 0, stats[4], 0]);
          } finally {
            m._DolphinWeb_RegionCallStats(0);
          }
        }
      }
    }
    assert.deepEqual([groups, lowered], prior);
  }
  return sites;
}

export async function checkTransfers({core, pc, asm, snapshot, fprf, translate, source, bigEndian,
    coreAssembleOptions, assembleRegion, census}) {
  const m = core.module;
  const {assemble} = coreAssembleOptions(m);
  assert.ok(assemble.chain);
  const text = readFileSync(new URL('src/aot-region-module.js', source), 'utf8');
  const load = code => import('data:text/javascript;base64,' +
    Buffer.from(code).toString('base64') + '#' + crypto.randomUUID());
  const counted = await load(chainAssembler(text));
  const split = await load(chainAssembler(text, {channels:true}));

  const [local, leaf, unused, external, outer, middle, unwind, guarded, left, right,
    indirect, second, third, exit] = Array.from({length:14}, (_, i) => pc + 64*i);
  const inc = asm.addi(7, 7, 1);
  const caller = (at, target, resume = asm.addi(4, 7, 1)) => [inc,
    target === null ? asm.bctrl() : asm.bl(at + 4, target), resume, asm.b(at + 12, exit)];
  const ret = n => [asm.addi(7, 7, n), asm.blr()];
  const mtlr6 = (31 << 26) | (6 << 21) | (8 << 16) | (467 << 1);
  const lfs = (48 << 26) | (1 << 21) | (5 << 16);
  const groups = [];
  for (const members of [
    [[local, caller(local, leaf)], [leaf, ret(4)], [unused, caller(unused, leaf)]],
    [[external, caller(external, leaf)]],
    [[outer, caller(outer, middle)]],
    [[middle, caller(middle, unwind)]],
    [[unwind, [mtlr6, asm.blr()]]],
    [[guarded, caller(guarded, leaf, lfs)]],
    [[left, caller(left, right)], [right, caller(right, left)]],
    [[indirect, caller(indirect, null)]],
    [[second, ret(5)]],
    [[third, ret(6)]]
  ]) {
    const jobs = [];
    for (const [entry, words] of members) {
      const job = await translate(words.map(w => w >>> 0), {entry});
      assert.ok(job.fragment && job.packet);
      jobs.push(job);
    }
    groups.push(jobs);
  }

  const hex = n => n.toString(16).padStart(8, '0');
  function install(units, {probe, sources, assembler} = {}) {
    let entries = 0;
    for (const [i, jobs] of units.entries()) {
      const fragments = jobs.map(j => j.fragment);
      const originals = sources?.[i].map(j => j.fragment);
      const before = structuredClone([fragments, originals]);
      const insert = originals ? probe.group(fragments, originals) : probe?.group(fragments);
      const bodies = fragments.map(f => {
        const name = 'r' + hex(fragments[0].entry) + '_f' + hex(f.entry);
        return insert ? insert(f, null, name) : f;
      });
      const link = probe || assembler ? assembler.assembleRegion : assembleRegion;
      const unit = link(bodies, {...assemble, fragmentEntries:true});
      assert.deepEqual([fragments, originals], before);
      assert.deepEqual([unit.hintsDropped, unit.hintsConflicting], [0, 0]);
      const pcs = unit.entries.map(([at]) => at);
      const expected = fragments.flatMap((f, i) => f.entries.map(entry => [entry, i]));
      assert.deepEqual(unit.entries, expected.sort(([a], [b]) => a - b));
      core.queueRegion(unit.bytes, pcs, jobs.map(({ranges, hash}) => ({ranges, hash})),
        fragments[0].layout);
      core.serviceRegions();
      entries += pcs.length;
      assert.equal(core.regionCount(), entries);
    }
  }

  const state = new Uint32Array(248);
  state[7] = 12;
  state[176] = 0x803f;
  let checks = 0;
  function run(entry, steps, chains, {budget = 32, target = exit, fp = true, memory = false, fault} = {}) {
    const reset = () => {
      state[5] = 0x80100000 + Number(fault !== undefined);
      state[6] = target;
      state[35] = target + 3; // bctrl clears both low bits
      state[37] = fp ? 0x2032 : 0x32;
      core.loadState(state, entry);
      // loadState copies the scratch words starting at state[176] to MEM1.
      // Check the big-endian destination before *both* executions.
      if (memory) assert.equal(readWords(core,state[5],1)[0],0x3f800000);
      core.setDowncount(budget);
    };
    reset();
    for (let i = 0; i < steps; ++i) assert.equal(core.interpretOne(), Number(fault !== undefined && i + 1 === steps));
    const expected = snapshot();
    if (fault !== undefined) {
      assert.equal(expected[47], 0x600);
      assert.equal(expected[240], fault);
      assert.equal(expected[242], state[5]);
    }
    if (memory) assert.equal(readWords(core,state[5],1)[0],17); // stw r7 after 12 + 1 + 4
    const ram = memory && Buffer.from(core.ram());
    reset();
    const before = core.regionChainStats().chained;
    assert.equal(core.dispatchRegion(), Number(fp));
    assert.deepEqual(snapshot(), expected);
    if (memory) assert.equal(Buffer.compare(core.ram(),ram),0);
    assert.equal(m._DolphinWeb_RegionCallDepthForTest(-1), 0);
    assert.equal(core.regionChainStats().chained - before, chains);
    ++checks;
  }

  function replay(units, exercise, study) {
    assert.equal(core.regionCount(), 0);
    core.setRegionsEnabled(true);
    core.setRegionChaining(true);
    try {
      install(units, study);
      if (study?.probe) assert.equal(study.probe.snapshot(), 0);
      const before = chainCounts(core);
      exercise();
      const after = chainCounts(core);
      return {chained:after.chained - before.chained, refused:after.refused - before.refused};
    } finally {
      core.setRegionChaining(false);
      core.setRegionsEnabled(false);
      m._DolphinWeb_AotForgetRegionsForTest();
      assert.equal(core.regionCount(), 0);
    }
  }

  function compare(units, exercise, sources, expectedChannels) {
    // The browser normally owns one probe arena for the whole session.
    // Here each replay retires its installed code before releasing it.
    let arena;
    const memory = {
      get HEAPU8() { return m.HEAPU8; },
      _malloc(n) {
        assert.equal(arena, undefined);
        arena = m._malloc(n) >>> 0;
        return arena;
      }
    };
    const assembler = expectedChannels ? split : counted;
    try {
      const probe = expectedChannels
        ? transferProbe(memory, census, instrumentFragment, increment, {channels:true})
        : transferProbe(memory, census, instrumentFragment, increment);
      assembler.bindStudy(probe);
      const reference = replay(units, exercise);
      assert.deepEqual(replay(units, exercise, {probe, sources, assembler}), reference);
      const activity = probe.snapshot();
      const {channels, ...report} = probe.report();
      assert.equal(channels, expectedChannels ? true : undefined);
      if (expectedChannels) {
        const measured = probe.channels();
        assert.deepEqual(measured, expectedChannels);
        for (const key of ['chained', 'refused'])
          assert.equal(Object.values(measured).reduce((sum, row) => sum + row[key], 0), reference[key]);
      }
      assert.deepEqual([report.modules, report.bodies], [units.length, units.flat().length]);
      const rows = probe.results(0, report.bodies);
      const sites = new Map(), skipped = new Map(), recovered = [];
      let i = 0;
      for (const group of units) for (const {fragment:f} of group) {
        const row = rows[i++];
        assert.equal(row.name, 'r' + hex(group[0].entry) + '_f' + hex(f.entry));
        assert.deepEqual(row.entries, f.entries);
        assert.equal(row.bytes, f.code.length);
        assert.ok(!sites.has(f.entry));
        sites.set(f.entry, row.sites);
        if (row.skipped) skipped.set(f.entry, row.skipped);
        if (Object.hasOwn(row, 'recovered')) {
          assert.equal(row.recovered, true);
          recovered.push(f.entry);
        }
      }
      return {activity, report, sites, skipped, recovered};
    } finally {
      assembler.bindStudy(null);
      if (arena && !core.regionCount()) m._free(arena);
    }
  }

  function transfers() {
    run(local, 6, 0);
    run(external, 6, 1);
    run(external, 6, 1); // warm slot
    run(external, 2, 0, {budget:2});
    run(external, 4, 1, {budget:3});
    run(outer, 8, 2, {target:outer + 8}); // skip the middle caller
    run(outer, 8, 2, {target:middle + 8});
    run(guarded, 4, 1, {fp:false}); // resume through the rejecting FP gate
    run(left, 132, 0, {budget:132}); // 64 calls, capped tail, budget exit
    run(indirect, 2, 0, {budget:2, target:third});
    run(indirect, 4, 0, {target:indirect + 8}); // direct continuation bypasses the head
    for (const target of [leaf, second, leaf, third, third]) run(indirect, 6, 2, {target});
    core.setRegionChaining(false);
    run(external, 2, 0);
    core.setRegionChaining(true);
    core.invalidate(leaf, 4);
    run(external, 2, 0); // slot no longer verified
  }

  const original = compare(groups, transfers);
  assert.deepEqual(original.recovered, []);
  const {activity, report, sites} = original;
  assert.deepEqual([report.calls, report.sites, report.skipped], [8, 9, 0]);
  for (const entry of [leaf, second, third, unwind]) assert.deepEqual(sites.get(entry), []);
  function direct(pc, target, local, invoked, outcomes = {}) {
    assert.deepEqual(sites.get(pc), [call(pc, target, local, invoked, outcomes)]);
  }
  direct(local, leaf, true, 1, {resumed:1});
  direct(unused, leaf, true, 0);
  direct(external, leaf, false, 5, {budget:1, chained:3, refused:2, propagated:3, resumed:2});
  direct(outer, middle, false, 2, {chained:2, resumed:1, propagated:1});
  direct(middle, unwind, false, 2, {nested:2, chained:2, mismatched:1, resumed:1});
  direct(guarded, leaf, false, 1, {chained:1, resumed:1, redispatched:1});
  direct(left, right, true, 32, {nested:31, propagated:32, capped:1});
  direct(right, left, true, 32, {nested:32, propagated:32, budget:1});
  assert.deepEqual(sites.get(indirect), [{kind:'indirect', pc:indirect, budget:1,
    target1:leaf, first:2, target2:second, second:1, other:2}]);
  assert.equal(activity, 75 + 5);
  const {lowered, passes} = lower(groups);
  for (const entry of [local, external, indirect, leaf]) assert.equal(passes.get(entry), 'registers');
  assert.deepEqual(compare(lowered, transfers), original);
  assert.deepEqual(compare(lowered, transfers, groups), original);
  // Five indirect calls and their flat returns cross both ways. Nested
  // direct returns unwind without a dispatcher lookup. Each completed
  // continuation ends with a jump to an uninstalled PC.
  const channels = {dispatch:{chained:10, refused:0}, jump:{chained:0, refused:11},
    call:{chained:8, refused:2}};
  assert.deepEqual(compare(groups, transfers, undefined, channels), original);
  assert.deepEqual(compare(lowered, transfers, groups, channels), original);
  console.log('Dolphin transfer comparisons', {fprf, checks, activity});

  // Break the recursive pair apart and move the indirect caller beside
  // its leaf. A same-module indirect call and return bypass the helper,
  // even with chaining off. The depth cap redirects to a tail jump.
  const jump = exit + 2048;
  const jumpJob = await translate([asm.b(jump, external + 8)], {entry:jump});
  assert.ok(jumpJob.fragment && jumpJob.packet);
  const owner = at => groups.flat().find(j => j.entry === at);
  const routed = [[owner(leaf), owner(indirect)], [owner(left)], [owner(right)],
    [owner(external)], [jumpJob]];
  function routes() {
    run(indirect, 6, 0, {target:leaf});
    run(indirect, 2, 0, {target:exit});
    run(indirect, 4, 1, {target:external + 8});
    run(jump, 3, 1);
    run(jump, 1, 0, {budget:1});
    run(left, 132, 65, {budget:132}); // 64 external calls, then one capped jump
    core.setRegionChaining(false);
    run(indirect, 6, 0, {target:leaf});
    run(indirect, 2, 0, {target:external + 8});
    run(jump, 1, 0);
    run(external, 2, 0);
    core.setRegionChaining(true);
  }
  const beforeRoutes = checks;
  const expected = {dispatch:{chained:1, refused:2}, jump:{chained:2, refused:5},
    call:{chained:64, refused:1}};
  const control = compare(routed, routes);
  assert.deepEqual(control.sites.get(left), [call(left, right, false, 32,
    {nested:31, chained:32, propagated:32, capped:1})]);
  assert.deepEqual(control.sites.get(right), [call(right, left, false, 32,
    {nested:32, chained:32, propagated:32, budget:1})]);
  assert.deepEqual(compare(routed, routes, undefined, expected), control);
  assert.deepEqual(compare(lower(routed).lowered, routes, routed, expected), control);
  console.log('Dolphin transfer channel comparisons', {fprf, checks:checks-beforeRoutes});
  const store = exit+64;
  const storeJob = await translate(caller(store,leaf,0x90e50000),{entry:store}); // stw r7,0(r5)
  if (process.env.DOLPHIN_PRIVATE_RETURN === '1' || process.argv[2] === '--private-return') {
    const {checkPrivateReturn} = await import('./private-return-oracle.mjs');
    const before = checks;
    const results = await checkPrivateReturn({core,census,source,owner,storeJob,translate,asm,caller,bigEndian,snapshot,
      local,leaf,unused,guarded,outer,middle,unwind,exit,run,replay,worker,assemble,assembleRegion});
    console.log('Dolphin private return comparisons',{fprf,checks:checks-before,...results});
  }
  const previous = checks;
  await checkPlacement({core,assemble,assembleRegion,bigEndian,asm,run,translate,groups:[...groups,[storeJob]],
    local,leaf,external,outer,middle,unwind,indirect,guarded,store,exit});
  console.log('Dolphin placement comparisons',{fprf,checks:checks-previous});
  const start = checks;
  const coverage = await checkCoverage({asm, translate, run, compare, leafJob:groups[0][1], storeJob, exit});
  console.log('Dolphin transfer scanner comparisons', {fprf, checks:checks-start});
  if (process.env.DOLPHIN_CALL_ORDER === '1') {
    const {registerCopies} = await import('./register-copies.js');
    const {ownerCopies,matchCopies} = await import('../desktop/machine/call-registers.mjs');
    const {readRegion} = await import('../desktop/machine/fallback-census.mjs');
    const scan = registerCopies(census);
    // The very same r7 is published, reloaded and consumed in both
    // directions on the installed, interpreter-checked local path.
    const owner = (at,lengths,words) => ({entries:lengths.map((_,i) => at+8*i),lengths,
      ops:words.map((w,i) => [at+4*i,w >>> 0])});
    for (const jobs of [groups[0],lowered[0]]) {
      const unit = assembleRegion(jobs.map(job => job.fragment),{...assemble,fragmentEntries:true});
      const module = readRegion(unit.bytes);
      const i = module.inner+2, j = i+1;
      const from = ownerCopies(module,i,scan), to = ownerCopies(module,j,scan);
      const a = owner(local,[2,2],caller(local,leaf)), b = owner(leaf,[2],ret(4));
      const site = {pc:local,lr:local+8,target:leaf};
      assert.deepEqual(matchCopies(a,b,site,from,to,j),{args:1,results:1,usedArgs:1,usedResults:1,
        restored:0,through:0,complete:true,words:[2,2,2]});
      assert.equal(matchCopies(a,b,site,from,to,j+1),null);
    }
    const {normalFirst} = await import('./call-order.js');
    const before = checks, trap = jump + 64;
    const wrapper = await translate(caller(trap, guarded).map(w => w >>> 0), {entry:trap});
    assert.ok(wrapper.fragment && wrapper.packet);
    const nested = [...groups, [wrapper]];
    function exercise() {
      run(local + 8, 2, 0); // public continuation without a call
      run(outer, 6, 2, {target:exit}); // status 3 through both callers
      run(guarded, 6, 1);
      run(trap, 7, 2, {fault:guarded + 8}); // misaligned lfs after the inner return
      transfers();
    }
    // Calls, unused, mismatches, returns reaching the CPU, cap, peak depth.
    const sites = checkCallOrder(normalFirst, census, m, replay, [
      {groups:nested, lowered:lower(nested).lowered, exercise, stats:[80, 0, 3, 1, 1, 64]},
      {groups:routed, lowered:lower(routed).lowered, exercise:routes, stats:[65, 0, 0, 0, 1, 64]},
      {...coverage, stats:[10, 0, 0, 0, 0, 1]}
    ]);
    console.log('Dolphin call order comparisons', {fprf, checks:checks-before, sites});
  }
}

// A probe that declines a whole owner must still leave that owner's calls
// executable. Compare actual chains as well as the observable site counts.
async function checkCoverage({asm, translate, run, compare, leafJob, storeJob, exit}) {
  const leaf = leafJob.entry, store = storeJob.entry;
  const guard = store + 64, branch = guard + 64, repeat = branch + 64;
  const indirect = repeat + 64, table = indirect + 64, far = table + 512;
  const combined = far + 64, distant = combined + 512;
  const lfs = 0xc0250000; // lfs f1,0(r5)
  const tail = at => [asm.bl(at, leaf), asm.b(at + 4, exit)];
  async function job(entry, words) {
    const result = await translate(words.map(w => w >>> 0), {entry});
    assert.ok(result.fragment && result.packet);
    return result;
  }
  const decrement = asm.addi(4, 4, -3);
  const loop = at => [lfs, decrement, asm.bc(16, 0, at + 8, at), ...tail(at + 12)];
  function sparse(entry, target, suffix) {
    const words = [];
    for (let i = 0; i < 7; ++i)
      words.push(asm.addi(3, 3, -1-i), asm.beq(entry + 8*i + 4, target));
    words.push(...suffix(entry + 56));
    while (words.length < 128) words.push(0);
    words.push(...tail(target));
    return words;
  }
  const groups = [
    [leafJob, await job(guard, [lfs, ...tail(guard + 4)])],
    [await job(branch, [asm.addi(7, 7, 1), asm.beq(branch + 4, branch + 16),
      ...tail(branch + 8), ...tail(branch + 16)])],
    [await job(repeat, loop(repeat))],
    [await job(indirect, [decrement, asm.bc(16, 0, indirect + 4, indirect),
      asm.bctrl(), asm.b(indirect + 12, exit)])],
    [await job(table, sparse(table, far, tail))],
    [await job(combined, sparse(combined, distant, loop))],
    [storeJob]
  ];
  const {lowered, passes} = lower(groups);
  assert.deepEqual(passes, new Map([[leaf,'registers'], [guard,'guards'], [branch,'branches'],
    [repeat,'repeat'], [indirect,'repeat'], [table,'tables'], [combined,'tables'], [store,'registers']]));
  function exercise() {
    run(guard, 0, 0, {fp:false});
    run(guard, 5, 0);
    run(branch, 6, 1);
    run(branch + 16, 4, 1);
    run(branch + 12, 1, 0); // resume without a call
    run(branch + 8, 1, 0, {budget:1});
    run(repeat, 13, 1, {target:0}); // CTR starts at 3
    run(repeat + 12, 4, 1);
    run(repeat + 12, 1, 0, {budget:1});
    run(indirect + 8, 4, 2, {target:leaf}); // bypass the CTR loop
    run(indirect + 8, 1, 0, {target:leaf, budget:1});
    run(table, 18, 1);
    run(far, 4, 1);
    run(far, 1, 0, {budget:1});
    run(far + 4, 1, 0);
    run(combined, 27, 1, {target:0});
    run(distant, 4, 1);
    run(store, 6, 1, {memory:true});
  }
  const control = compare(groups, exercise);
  const optimized = compare(lowered, exercise);
  const external = (pc, n = 1, budget = 0) =>
    call(pc, leaf, false, n, {lr:pc + 4, chained:n, resumed:n, budget});
  const expected = new Map([
    [leaf, []],
    [guard, [call(guard, leaf, true, 1, {resumed:1})]],
    [branch, [external(branch + 16), external(branch + 8, 1, 1)]],
    [repeat, [external(repeat + 12, 2, 1)]],
    [indirect, [{kind:'indirect', pc:indirect + 8, budget:1,
      target1:leaf, first:1, target2:null, second:0, other:0}]],
    [table, [external(far, 1, 1), external(table + 56)]],
    [combined, [external(distant), external(combined + 68)]],
    [store, [call(store, leaf, false, 1, {chained:1, resumed:1})]]
  ]);
  assert.deepEqual(control.sites, expected);
  assert.deepEqual([control.activity, control.report.calls, control.report.sites, control.report.skipped],
    [11, 9, 10, 0]);
  assert.deepEqual(control.recovered, []);
  assert.deepEqual(optimized.recovered, []);
  const recovered = [repeat, indirect, table, combined];
  assert.deepEqual(compare(lowered, exercise, groups), {...control, recovered});
  // Count all helpers, including the six external calls in the three
  // direct owners missed by the single-input scanner. The guard's call
  // stays local. The indirect call and return use the dispatcher.
  const channels = {dispatch:{chained:2, refused:0}, jump:{chained:0, refused:13},
    call:{chained:9, refused:0}};
  assert.deepEqual(compare(lowered, exercise, undefined, channels), optimized);
  assert.deepEqual(compare(lowered, exercise, groups, channels), {...control, recovered});

  // The single-input scanner cannot establish a loop or sparse table's
  // original dispatch. Only direct call relocations contribute to skipped.
  // The indirect call above still takes two chains, despite skipped = 0
  // for this owner. Its execution count is unknown from this scan.
  for (const pc of recovered) expected.set(pc, []);
  assert.deepEqual(optimized.sites, expected);
  assert.deepEqual(optimized.skipped, new Map([[repeat, 1], [table, 2], [combined, 2]]));
  assert.deepEqual([optimized.activity, optimized.report.calls, optimized.report.sites,
    optimized.report.skipped], [4, 9, 4, 5]);
  return {groups, lowered, exercise};
}
