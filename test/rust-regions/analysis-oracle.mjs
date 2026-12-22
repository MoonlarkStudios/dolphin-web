// SPDX-License-Identifier: GPL-2.0-or-later
// Synthetic guest programs. The offline replay commands only
// recompile verified local captures and never execute the result.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {revision} from '../../scripts/runtime.mjs';
import {analysisCompiler} from './analysis.js';
import {checkDirect} from './direct-oracle.mjs';
import {checkGuards} from './guard-oracle.mjs';
import {checkBatch} from './batch-oracle.mjs';
import {checkExpressions} from './expression-oracle.mjs';
import {checkLoadGroups} from './load-group-oracle.mjs';
import {checkFpOutline} from './fp-oracle.mjs';
import {checkPairedCall} from './paired-call-oracle.mjs';
import {checkPaired} from './paired-oracle.mjs';
import {checkCallRegion} from './call-region-oracle.mjs';
import {checkRegisterSave} from './register-save-oracle.mjs';
import {checkGatherStores} from './gather-oracle.mjs';
import {checkWordReturns} from './word-return-oracle.mjs';
import {checkTransfers} from './transfer-oracle.mjs';
import {checkParent} from './parent-oracle.mjs';
import {checkLeaf} from './leaf-oracle.mjs';
import {loadPrivateAssembler} from './private-assembler.mjs';

const checkout = process.env.DOLPHIN_SOURCE || 'vendor/wasm-dolphin';
const git = (...args) => execFileSync('git', ['-C', checkout, ...args], {encoding:'utf8'});
assert.equal(git('rev-parse', 'HEAD').trim(), revision);
git('diff', '--quiet', revision, '--', 'src', 'tests/helpers', 'tests/aot-asm.mjs');
const source = pathToFileURL(checkout + '/');
const upstream = name => import(new URL(name, source));
const {loadAotCore, bigEndian, ORACLE_CODE:pc} = await upstream('tests/helpers/aot-core-equivalence.mjs');
const {PRODUCTION_DISABLE_MASK:mask} = await upstream('tests/helpers/jit-oracle.mjs');
const {asm} = await upstream('tests/aot-asm.mjs');
const {coreAotKeyParts, coreAssembleOptions, coreHeapBases, coreRegionTranslator} =
  await upstream('src/aot-orchestrator.js');
const {regionHash} = await upstream('src/aot-plan.js');
// The linked core keeps recycled table slots on globalThis. Two instances
// with independent function tables must never share that pool.
if (process.argv[2] === '--chain-stub') {
  const {checkChainStub} = await import('./chain-stub-oracle.mjs');
  await checkChainStub({loadAotCore, pc, asm, bigEndian, mask, regionHash, coreAssembleOptions});
  process.exit(0);
}
const {assembleRegion, claimEntries, patchRegionHeap, regionHeapOfBytes} = await upstream('src/aot-region-module.js');
const {assembleRegion:assembleSplit} = await loadPrivateAssembler(
  readFileSync(new URL('src/aot-region-module.js', source), 'utf8'));
const {probeRelaxedMadd} = await upstream('src/relaxed-madd-probe.js');
const worker = new URL('../../compiler/target/wasm32-unknown-unknown/release/examples/analysis_worker.wasm', import.meta.url);
const analysis = new WebAssembly.Module(readFileSync(worker));
const census = new WebAssembly.Module(readFileSync(new URL('region_census.wasm', worker)));
const paired = new WebAssembly.Module(readFileSync(new URL('paired_guard.wasm', worker)));
const lab = new WebAssembly.Module(readFileSync(new URL('../paired_worker.wasm', worker)));
const callRegion = new WebAssembly.Module(readFileSync(new URL('call_region.wasm', worker)));
const save = new WebAssembly.Module(readFileSync(new URL('register_save.wasm', worker)));
const wordReturn = new WebAssembly.Module(readFileSync(new URL('word_return.wasm', worker)));
const scalarRun = () => new WebAssembly.Module(readFileSync(new URL(
  '../../compiler/target/research/wasm32-unknown-unknown/release/examples/scalar_prefix.wasm',import.meta.url)));
const compile = analysisCompiler(analysis);
assert.equal(probeRelaxedMadd(), 'fused');
const core = await loadAotCore(pathToFileURL('libretro-build/browser-probe-region-analysis/'));
const m = core.module;
assert.equal(typeof m._DolphinWeb_AotAnalysisForTest, 'function');
m._SetCachedInterpreterDisableMask(mask);
m._DolphinWeb_SetFusedMadd(1);
assert.equal(m._DolphinWeb_FusedMadd(), 1);
const base = m._DolphinWeb_AotTestSetUp() >>> 0;
const ptr = m._malloc(16);
assert.ok(base && ptr);
m._DolphinWeb_JitStateLayout(ptr);
const layout = Array.from(new Uint32Array(m.HEAPU8.buffer, ptr, 4));
m._free(ptr);
assert.deepEqual(layout, [0, 4, 752, 1]);

function cppRegion(...fragments) {
  return link(assembleRegion, fragments);
}

function splitRegion(...fragments) {
  return link(assembleSplit, fragments);
}

function link(assembleBody, fragments) {
  const {assemble} = coreAssembleOptions(m);
  const {bytes, hintsConflicting, hintsDropped} = assembleBody(fragments, {...assemble, fragmentEntries:true});
  if (assembleBody === assembleSplit) assert.deepEqual([hintsConflicting, hintsDropped], [0, 0]);
  const handle = core.compile(bytes);
  assert.ok(handle > 0);
  return handle;
}

function snapshot() {
  const state = new Uint32Array(250);
  state.set(core.state());
  state[248] = new Uint32Array(m.HEAPU8.buffer, base + layout[1], 1)[0];
  state[249] = core.downcount();
  return state;
}

// Copy the borrowed view before another translation can reuse its storage.
// Reject oversized counts, truncated records, reserved bits and trailing data.
function readAnalysis() {
  const at = m._DolphinWeb_AotAnalysisForTest() >>> 0;
  if (!at) return null;
  const {buffer} = m.HEAPU8;
  assert.ok(at % 4 === 0 && at + 32 <= buffer.byteLength);
  const length = new Uint32Array(buffer, at, 2)[1];
  assert.ok(length >= 8 && length <= 8 + 64 * (5 + 264 * 12) && at + length * 4 <= buffer.byteLength);
  const packet = new Uint32Array(buffer, at, length).slice();
  assert.equal(packet[0], 0x31414e41);
  assert.equal(packet[1], length);
  assert.ok(packet[7] > 0 && packet[7] <= 64);
  let cursor = 8;
  for (let i = 0; i < packet[7]; ++i) {
    assert.ok(cursor + 5 <= length && packet[cursor + 3] < 128);
    const count = packet[cursor + 4];
    cursor += 5;
    assert.ok(count > 0 && count <= 264 && cursor + count * 12 <= length);
    for (let j = 0; j < count; ++j, cursor += 12) assert.ok(packet[cursor + 3] < 4096);
  }
  assert.equal(cursor, length);
  return packet;
}

// The pinned analyzer wants CA and FPRF at block exit even in the mode
// that does not emulate FPRF. All ops in these accepted fixtures cost one.
const direct = (1 << 6) | (1 << 11);
const terminal = 1 << 1;
const unknown = 0xffff_ffff;
function op({flags = 0, target = unknown, reads = 0, writes = 0, live = 0, discard = 0, wantsFprf = true,
    fprIn = 0, fprOut = 0, cr = 0} = {}) {
  return [1, direct | (Number(wantsFprf) << 8) | flags, target, reads, writes, live, discard, fprIn, fprOut, cr];
}
const branch = (target, cr = 0) => op({flags:terminal, target, cr});
const writer = 0xfc00004c; // mtfsb1
const taken = pc + 64, exit = pc - 32;
const add = asm.addi(3, 3, 7);
const pair = (bo, bit) => [add, asm.bc(bo, bit, pc + 4, taken), asm.addi(4, 3, -5), asm.b(pc + 12, exit)];
const input = new Uint32Array(248);
input[37] = 0x2032;

for (const fprf of [0, 1]) {
  m._DolphinWeb_SetFprfForTest(fprf);
  const identity = () => ({...coreAotKeyParts(m), layout:m._DolphinWeb_AotLayoutHash() >>> 0,
    heapBases:coreHeapBases(m)});
  const key = identity();
  assert.equal(key.compilerVersion, 0x72c00025);
  assert.deepEqual([key.codegenMask, key.layout], fprf ? [0xc8270000, 0x9ad4b883] : [0x48270000, 0x225b3795]);
  assert.equal(key.codegenMask & 0x3fffffff, mask);
  // A continuation is another translation and would replace the borrowed view.
  const translator = coreRegionTranslator(m, {mask:key.codegenMask, maxContinuations:0});

  async function translate(words, {entry = pc, hash, ranges = [[entry, entry + 4 * words.length]],
    engine = translator} = {}) {
    core.load(entry, bigEndian(words));
    core.loadState(input, entry);
    hash ??= regionHash(at => words[(at - entry) / 4], ranges);
    const [result] = await engine.translate([{entry, ranges, hash}]);
    const packet = readAnalysis();
    assert.equal(result.entry, entry);
    return {...result, packet, hash, ranges};
  }

  if (process.argv[2] === '--register-restore' || (!process.argv[2] && process.env.DOLPHIN_REGISTER_RESTORE === '1')) {
    const {checkRegisterRestore} = await import('./restore-joined-oracle.mjs');
    await checkRegisterRestore({core, pc, asm, base, translate, claimEntries, cppRegion, snapshot, fprf,
      identity, regionHash, worker:new WebAssembly.Module(readFileSync(new URL('register_restore.wasm', worker)))});
    if (process.argv[2]) continue;
  }

  if (process.argv[2] === '--bias' || (!process.argv[2] && process.env.DOLPHIN_BIAS === '1')) {
    assert.equal(process.env.DOLPHIN_BIAS, '1');
    const {checkBias} = await import('./bias-oracle.mjs');
    await checkBias({core, pc, asm, base, translate, claimEntries, cppRegion, snapshot, fprf});
    if (process.argv[2]) continue;
  }

  if (process.argv[2] === '--lanes' || (!process.argv[2] && process.env.DOLPHIN_LANES === '1')) {
    assert.equal(process.env.DOLPHIN_LANES, '1');
    const {checkLanes} = await import('./lane-oracle.mjs');
    await checkLanes({core, pc, asm, base, translate, claimEntries, cppRegion, snapshot, fprf,
      worker:new WebAssembly.Module(readFileSync(new URL(
        '../../compiler/target/research/wasm32-unknown-unknown/release/region_worker.wasm',import.meta.url)))});
    if (process.argv[2]) continue;
  }

  if (process.argv[2] === '--endian' || (!process.argv[2] && process.env.DOLPHIN_ENDIAN === '1')) {
    assert.equal(process.env.DOLPHIN_ENDIAN, '1');
    const {checkEndian} = await import('./endian-oracle.mjs');
    await checkEndian({core, pc, asm, base, translate, claimEntries, cppRegion, snapshot, fprf,
      worker:new WebAssembly.Module(readFileSync(new URL(
        '../../compiler/target/research/wasm32-unknown-unknown/release/region_worker.wasm',import.meta.url)))});
    if (process.argv[2]) continue;
  }

  if (process.argv[2] === '--cycle' || (!process.argv[2] && process.env.DOLPHIN_CYCLE === '1')) {
    assert.equal(process.env.DOLPHIN_CYCLE, '1');
    const {checkCycle} = await import('./cycle-oracle.mjs');
    await checkCycle({core, pc, asm, base, translate, claimEntries, cppRegion, snapshot, fprf,
      worker:new WebAssembly.Module(readFileSync(new URL(
        '../../compiler/target/research/wasm32-unknown-unknown/release/region_worker.wasm',import.meta.url)))});
    if (process.argv[2]) continue;
  }

  if (process.argv[2] === '--deferred' || (!process.argv[2] && process.env.DOLPHIN_DEFERRED_CR === '1')) {
    assert.equal(process.env.DOLPHIN_DEFERRED_CR, '1');
    const {checkDeferred} = await import('./deferred-oracle.mjs');
    await checkDeferred({core, pc, asm, base, translate, claimEntries, cppRegion, snapshot, fprf,
      worker:new WebAssembly.Module(readFileSync(new URL(
        '../../compiler/target/research/wasm32-unknown-unknown/release/region_worker.wasm',import.meta.url)))});
    if (process.argv[2]) continue;
  }

  if (process.argv[2] === '--scalar-run' || (!process.argv[2] && process.env.DOLPHIN_SCALAR_RUN === '1')) {
    const {checkScalarRun} = await import('./scalar-run-oracle.mjs');
    const {checkScalarBatch} = await import('./scalar-batch-oracle.mjs');
    const context = {core,pc,asm,base,translate,claimEntries,identity,regionHash,
      cppRegion,snapshot,fprf,worker:scalarRun()};
    await checkScalarRun(context);
    await checkScalarBatch(context);
    if (process.argv[2]) continue;
  }

  if (!process.argv[2] || process.argv[2] === '--scalar-prefix') {
    const {checkScalarPrefix} = await import('./scalar-prefix-oracle.mjs');
    await checkScalarPrefix({core,pc,asm,base,translate,claimEntries,identity,regionHash,
      cppRegion,snapshot,fprf,worker:new WebAssembly.Module(readFileSync(new URL('scalar_prefix.wasm',worker)))});
    if (process.argv[2]) continue;
  }

  if (process.argv[2] === '--call-tiers' || process.argv[2] === '--private-return') {
    const tiers = process.argv[2] === '--call-tiers';
    const split = !tiers || process.argv[3] === 'private-return';
    assert.equal(process.argv.length,tiers && split ? 4 : 3);
    const {callTierFixture} = await import('./call-tier-fixture.mjs');
    const context = {core,base,pc,asm,census,translate,coreAssembleOptions,
      assembleRegion,claimEntries,patchRegionHeap,snapshot};
    let privateReturn;
    if (split) {
      const {privateReturnBuilder} = await import('./private-return.js');
      const adapter = new WebAssembly.Module(readFileSync(new URL('private_return.wasm',worker)));
      privateReturn = {build:privateReturnBuilder(adapter,census),assembleSplit};
    }
    if (tiers) {
      const {callTiers} = await import('./call-tiers.mjs');
      console.log(JSON.stringify(await callTiers(options => callTierFixture(context,options),privateReturn)));
      break;
    }
    await checkTransfers({...context,fprf,source,bigEndian});
    const {modules,cases} = await callTierFixture(context,{privateReturn});
    const large = await callTierFixture(context,{privateReturn,extra:60});
    assert.equal(large.labels,84);
    // Two entry paths per arm, including one additional marked copy per fixture.
    const checks = 2*((modules.length+1)*cases.length+(large.modules.length+1)*large.cases.length);
    console.log('Dolphin private return depth checks',{fprf,checks});
    continue;
  }

  if (['--private-return-replay','--private-return-module'].includes(process.argv[2])) {
    const full = process.argv[2] === '--private-return-module';
    try {
      assert.ok([8,9].includes(process.argv.length));
      const run = full ? (await import('./private-return-module.mjs')).replayReturnModule :
        (await import('./private-return-replay.mjs')).replayReturns;
      const report = await run(process.argv.slice(3),{source,core,translate,identity,census,
        api:{coreAotKeyParts,coreHeapBases,regionHash},
        worker:new WebAssembly.Module(readFileSync(new URL('private_return.wasm',worker))),
        claimEntries,assembleRegion,assembleSplit,coreAssembleOptions,patchRegionHeap,regionHeapOfBytes});
      for (const row of full ? [report] : report) console.log(JSON.stringify(row));
    } catch (error) {
      const tail = full ? 'INPUTS [TRACE_DIRECTORY]' : 'INPUTS_OR_DASH [SCENE]';
      console.error(/^(?:(?:(?:Source|Group|Return|Paired) replay|Return module|Invalid private return probe) (?:failed )?at [a-z ]+|Unverified (?:checkpoint source|linked estimate tables|private return(?: [a-z ]+)?|caller inlining)|Could not verify block screen for scene [A-E])$/.test(error.message) ?
        error.message : 'Return replay failed. Expected REFERENCE PLACED ORIGINAL MULTI '+tail+'.');
      process.exitCode = 1;
    }
    break;
  }

  if (['--scalar-replay','--scalar-coverage','--scalar-runs'].includes(process.argv[2])) {
    const runs = process.argv[2] === '--scalar-runs';
    const coverage = runs || process.argv[2] === '--scalar-coverage';
    try {
      assert.ok((runs ? [7,8,9] : coverage ? [7,8] : [8,9]).includes(process.argv.length));
      const {replayScalar,replayScalarCoverage,replayScalarRuns} = await import('./scalar-replay.mjs');
      const run = runs ? replayScalarRuns : coverage ? replayScalarCoverage : replayScalar;
      const report = await run(process.argv.slice(3,runs ? 8 : undefined),{core,translate,identity,regionHash,
        worker:runs ? scalarRun() : new WebAssembly.Module(readFileSync(new URL('scalar_prefix.wasm',worker))),
        output:runs ? process.argv[8] : undefined,
        claimEntries,assembleRegion,coreAssembleOptions,patchRegionHeap});
      for (const row of coverage ? report : [report]) console.log(JSON.stringify(row));
    } catch (error) {
      const tail = runs ? '[SCENE [TRACE]]' : coverage ? '[SCENE]' : 'SCENE [TRACE]';
      console.error(/^(?:Scalar replay failed at [a-z ]+|Paired replay failed at [a-z ]+|Could not verify block screen for scene [A-E])$/.test(error.message) ?
        error.message : 'Scalar replay failed. Expected REFERENCE PLACED ORIGINAL MULTI '+tail+'.');
      process.exitCode = 1;
    }
    break;
  }

  if (process.argv[2] === '--paired-replay') {
    try {
      assert.ok([5,6].includes(process.argv.length));
      const {replayPaired} = await import('./paired-replay.mjs');
      const report = await replayPaired(process.argv.slice(3),{core,translate,identity,regionHash,
        api:{regionHash,coreHeapBases,coreAotKeyParts},
        census,paired,lab,claimEntries,assembleRegion,coreAssembleOptions,patchRegionHeap});
      for (const row of report) console.log(JSON.stringify(row));
    } catch (error) {
      console.error(/^Paired replay failed at [a-z ]+$/.test(error.message) ?
        error.message : 'Paired replay failed. Expected REFERENCE PLACED [SCENE].');
      process.exitCode = 1;
    }
    break;
  }

  if (process.argv[2] === '--restore-replay') {
    assert.equal(process.argv.length,8);
    const {replayRestore} = await import('./restore-replay.mjs');
    try {
      const report = await replayRestore(process.argv.slice(3),{core,source,translate,identity,regionHash,
        claimEntries,assembleRegion,coreAssembleOptions,patchRegionHeap},
      new WebAssembly.Module(readFileSync(new URL('register_restore.wasm',worker))));
      console.log(JSON.stringify(report));
    } catch (error) {
      if (/^Restore replay failed at [a-z ]+$/.test(error.message)) throw error;
      throw Error('Cannot verify private restore group');
    }
    break;
  }

  if (['--load-replay','--cumulative-load-replay','--load-code'].includes(process.argv[2])) {
    try {
      const padded = process.argv[2] !== '--load-replay';
      const inspect = process.argv[2] === '--load-code';
      assert.ok(inspect ? process.argv.length === 9 && process.argv[8] :
        process.argv.length === 8 || (!padded && process.argv.length === 9));
      const {replayLoads} = await import('./load-replay.mjs');
      const report = await replayLoads(process.argv.slice(3,inspect ? 8 : undefined),{source,core,translate,identity,
        api:{regionHash,coreHeapBases,coreAotKeyParts},regionHash,analysis,census,
        claimEntries,assembleRegion,coreAssembleOptions,patchRegionHeap,regionHeapOfBytes},
      {padded,codeDir:inspect ? process.argv[8] : undefined});
      console.log(JSON.stringify(report));
    } catch (error) {
      // The source and the serialized fixture must stay private.
      console.error(/^Load replay failed at [a-z ]+$/.test(error.message) ?
        error.message : 'Load replay failed. Expected REFERENCE PLACED ORIGINAL MULTI INPUTS [DIAGNOSTIC_DIR].');
      process.exitCode = 1;
    }
    break;
  }

  if (process.argv[2] === '--register-replay') {
    try {
      assert.ok([6,8].includes(process.argv.length));
      const {replayRegisters} = await import('./register-replay.mjs');
      const report = await replayRegisters(process.argv.slice(3),{core,translate,claimEntries,
        api:{regionHash,coreHeapBases,coreAotKeyParts},assembleRegion,coreAssembleOptions,patchRegionHeap});
      console.log(JSON.stringify(report));
    } catch (error) {
      // Suppress private paths, machine labels and source words.
      console.error(/^Register replay failed at [a-z ]+$/.test(error.message) ?
        error.message : 'Register replay failed. Expected DISPATCH_DIR REFERENCE CAPTURES_DIR [NATIVE_DIR NEW_DIR].');
      process.exitCode = 1;
    }
    break;
  }

  async function check(words, blocks) {
    const {fragment, packet, hash, ranges} = await translate(words);
    assert.ok(packet && fragment);
    assert.equal(fragment.layout, key.layout);
    assert.deepEqual(fragment.heapBases, key.heapBases);
    assert.deepEqual(fragment.entries, blocks.map(({index}) => pc + 4 * index));
    const expected = [0x31414e41, 0, pc, key.codegenMask, key.layout,
      parseInt(hash.slice(8), 16), parseInt(hash.slice(0, 8), 16), blocks.length];
    for (const {index, flags = 0, ops} of blocks) {
      const start = pc + 4 * index;
      expected.push(start, start + 4 * ops.length, ops.length, flags, ops.length);
      ops.forEach((fields, i) => expected.push(start + 4 * i, words[index + i], ...fields));
    }
    expected[1] = expected.length;
    // The alternative translator shares the emitter, but has no plan hash.
    // It must clear the publication without affecting our private copy.
    const control = core.translate(pc, {mask:key.codegenMask, ranges});
    assert.equal(readAnalysis(), null);
    assert.deepEqual(fragment, {...control, layout:key.layout});
    assert.deepEqual(packet, Uint32Array.from(expected));
  }

  for (const bo of [4, 12]) for (let bit = 0; bit < 32; ++bit) {
    await check(pair(bo, bit), [
      {index:0, ops:[op({reads:8, writes:8}), branch(taken, 1 << (bit >>> 2))]},
      {index:2, ops:[op({reads:8, writes:16}), branch(exit)]}
    ]);
  }
  // Discovery follows the branch target before the fallthrough.
  await check([asm.beq(pc, pc + 8), asm.b(pc + 4, exit), asm.b(pc + 8, taken)], [
    {index:0, ops:[branch(pc + 8, 1)]}, {index:2, ops:[branch(taken)]}, {index:1, ops:[branch(exit)]}
  ]);
  // The skipped FPSCR writer separates the final prefix from an overwrite
  // of r3. Only r4's write remains in the first op's live/discardable sets.
  await check([add, asm.li(4, 11), writer, asm.li(3, 0), asm.blr()], [
    {index:0, ops:[op({reads:8, writes:8, live:16, discard:16}), op({writes:16})]},
    {index:3, flags:4, ops:[op({writes:8}), branch(unknown, 1)]}
  ]);
  // fadd preserves the second lane of f1, making it both input and output.
  const fadd = 0xfc22182a;
  const fp = first => op({flags:(Number(first) << 2) | (1 << 9) | (1 << 10), fprIn:14, fprOut:2});
  await check([fadd, asm.b(pc + 4, exit)], [
    {index:0, flags:8, ops:[fp(true), branch(exit)]}
  ]);
  // Only the first FP instruction needs an availability check. A prefix
  // cut must reset the analyzer's FP statistics before it runs again.
  await check([fadd, fadd, asm.b(pc + 8, exit)], [
    {index:0, flags:8, ops:[fp(true), fp(false), branch(exit)]}
  ]);
  await check([add, fadd, fadd, writer, asm.b(pc + 16, exit)], [
    // The first fadd overwrites FPRF. The preceding addi has no need
    // for the earlier value, even though the fadd itself may exit.
    {index:0, flags:8, ops:[op({reads:8, writes:8, wantsFprf:false}), fp(true), fp(false)]},
    {index:4, ops:[branch(exit)]}
  ]);

  const words = pair(12, 2);
  const good = await translate(words);
  assert.ok(good.packet);
  const bad = (good.hash.startsWith('a') ? 'b' : 'a') + good.hash.slice(1);
  const mismatch = await translate(words, {hash:bad});
  assert.equal(mismatch.reason, 'hash-mismatch');
  assert.equal(mismatch.packet, null);
  assert.ok((await translate(words)).packet);
  const refused = await translate([writer, asm.blr()]);
  assert.equal(refused.reason, 'untranslatable');
  assert.equal(refused.packet, null);
  assert.ok((await translate(words)).packet);
  const unbound = await translate(words, {hash:'0000000000000000'});
  assert.deepEqual(unbound.fragment, good.fragment);
  assert.equal(unbound.packet, null);
  assert.ok((await translate(words)).packet);
  core.load(pc, bigEndian([writer, asm.blr()]));
  assert.equal(core.translate(pc, {mask:key.codegenMask, ranges:[[pc, pc + 8]]}), null);
  assert.equal(readAnalysis(), null);

  // The translator can accept a block outside the provided range. Its
  // unrelated hash must never authorize analysis for that entry.
  assert.ok((await translate(words)).packet);
  const outside = await translate(words, {ranges:[[pc + 8, pc + 16]]});
  assert.ok(outside.fragment);
  assert.equal(outside.packet, null);

  // The packet limit applies to actual accepted blocks. Do not truncate
  // a larger fragment and accidentally pass off its prefix as complete.
  const chain = Array.from({length:65}, (_, i) => asm.b(pc + 4 * i, pc + 4 * (i + 1)));
  const full = await translate(chain);
  assert.equal(full.fragment.entries.length, 64);
  assert.equal(full.packet[7], 64);
  const engine = coreRegionTranslator(m, {mask:key.codegenMask, maxContinuations:0, maxBlocks:65});
  const over = await translate(chain, {engine});
  assert.equal(over.fragment.entries.length, 65);
  assert.equal(over.packet, null);
  console.log('Dolphin region analysis matched', {fprf});
  await checkDirect({core, pc, asm, bigEndian, mask, upstream, snapshot, fprf, analysis:{key, readAnalysis, compile}});
  const context = {core, pc, asm, bigEndian, mask:key.codegenMask, cppRegion, snapshot, fprf};
  checkGuards({...context, corrected:true});
  checkBatch(context);
  await checkExpressions({...context, translate, identity, regionHash, claimEntries, base});
  await checkLoadGroups({...context, translate, identity, regionHash, claimEntries, census, analysis});
  await checkFpOutline({...context, source, upstream, regionHash, translatePaired:translate, census, paired});
  await checkPaired({...context, translate, claimEntries, base, census, worker:paired, lab, identity, regionHash, splitRegion});
  await checkPairedCall({...context, translate, census, worker:paired, identity, regionHash,
    api:{regionHash,coreHeapBases,coreAotKeyParts},lab,
    assembleRegion, coreAssembleOptions, claimEntries, base});
  await checkCallRegion({...context, source, upstream, regionHash, claimEntries, base, census,
    worker:callRegion, identity, translate, splitRegion});
  await checkRegisterSave({...context, translate, claimEntries, base, worker:save, identity, regionHash,
    assembleRegion, coreAssembleOptions});
  if (process.env.DOLPHIN_REGISTER_RUN === '1') {
    const {checkRegisterRun} = await import('./register-run-oracle.mjs');
    for (const lanes of [false,true])
      await checkRegisterRun({...context, translate, claimEntries, base, identity, regionHash,
        assembleRegion, coreAssembleOptions},lanes);
  }
  // Private offsets and module digests apply only to the audited link.
  // The synthetic fixture is required on every build.
  if (process.env.DOLPHIN_GATHER_STORE === '1')
    await checkGatherStores({...context,base,translate,assembleRegion,coreAssembleOptions,claimEntries});
  await checkWordReturns({...context, translate, claimEntries, base, census, worker:wordReturn,
    identity, regionHash, splitRegion});
  await checkTransfers({...context, translate, source, coreAssembleOptions, assembleRegion, census});
  if (process.env.DOLPHIN_DISPATCH_EXIT === '1') {
    const {checkDispatch} = await import('./dispatch-oracle.mjs');
    await checkDispatch({...context, translate, coreAssembleOptions, assembleRegion, claimEntries});
  }
  await checkParent({...context, translate, census, worker:callRegion, identity, regionHash,
    assembleRegion, assembleSplit, coreAssembleOptions, claimEntries});
  await checkLeaf({...context, translate, census, identity, regionHash, assembleRegion,
    coreAssembleOptions, claimEntries});
}

if (!process.argv[2] &&
    process.env.DOLPHIN_CHAIN_STUB === '1') {
  execFileSync(process.execPath, [fileURLToPath(import.meta.url), '--chain-stub'], {stdio:'inherit'});
}
