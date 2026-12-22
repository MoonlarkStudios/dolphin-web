// SPDX-License-Identifier: GPL-2.0-or-later
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {uniqueNames} from './rust-regions/machine-sample.mjs';
import {browserWeights, nativeWeights, compareBodies, pairedMemory, multiEntryMemory} from './desktop/machine/weights.mjs';
import {summarize} from './desktop/machine/compare.mjs';
import {matchDirect, matchTiming} from './desktop/machine/direct-code.mjs';
import {outcomes} from './desktop/machine/paired-hits.mjs';

const name = 'r00000004_f00000004';
const ops = [[4, 1], [8, 2]];
const body = {id:0, name, entry:4, entries:[4], index:10, wasmBytes:5, ops, ms:8, periodMs:[5,3]};
const block = {pc:4, physical:4, flags:3, published:2, ops,
  near:{bytes:'9090', samples:3, hits:[[0,1],[1,2]]}, far:{bytes:'', samples:0, hits:[]}};

test('counter evidence joins by name and exact guest words without extrapolating from visits', () => {
  const count = {name, words:[1,2], passed:6, failed:1};
  const extra = {...count, name:'r00000008_f00000008', passed:40};
  const compile = words => words[0] === 1;
  const check = (bodies, input = body, visits = 7) =>
    outcomes([{body:input, browser:2}], {version:1, bodies}, visits, compile, 20);
  const result = check([count, extra], body, 48);
  assert.deepEqual(result, {all:{sites:2, passed:46, failed:2}, unmatched:{sites:1, passed:40, failed:1},
    selected:[], missing:0, percent:{onlyPass:0, onlyFail:0, mixed:10, idle:0}});
  assert.equal(check([extra], body, 41).missing, 1);
  for (const change of [{words:[1,3]}, {words:[2,1]}, {failed:2}, {failed:-1, passed:8}, {name:'bad'}])
    assert.throws(() => check([{...count, ...change}]));
  for (const change of [{entries:[4,8]}, {ops:null}, {ops:[[4,1],[12,2]]}])
    assert.throws(() => check([count], {...body, ...change}));
  assert.throws(() => check([count, count], body, 14));
});

test('a block touching multiple occurrences and bodies is counted once for the cohort', () => {
  const rows = compareBodies([body,
    {...body, ops:[ops[1], ops[1]], ms:3}, {...body, ops:null, ms:2}],
  [block, {...block, ops:[[4,5]]}], 2, 0.25);
  assert.deepEqual(rows.map(r => r.exact.length), [1,0,0]);
  assert.deepEqual(rows.map(r => r.overlap), [0.75,0.75,0]);
  const report = summarize({scene:'A', rows, total:10, perTick:0.25});
  assert.equal(report.verified.browser, 5.5);
  assert.equal(report.verified.overlappingNative, 0.75);
  assert.equal(report.candidates[0].difference, 3.25);
  assert.ok(!JSON.stringify(report).includes(name));
});

test('an ordered match needs one contiguous guest entry, full length and exact words', () => {
  for (const changed of [{entry:0}, {entries:[4,8]}, {ops:[ops[1], ops[0]]}, {ops:[[4,1]]},
    {ops:[[4,1],[8,3]]}, {ops:[[4,1],[12,2]]}]) {
    const [result] = compareBodies([{...body, ...changed}], [block], 1, 1);
    assert.equal(result.exact.length, 0);
  }
  const [ambiguous] = compareBodies([body], [block, {...block, flags:0}], 1, 1);
  assert.equal(ambiguous.exact.length, 2);
  assert.deepEqual(summarize({rows:[ambiguous], total:20, perTick:1}).candidates, []);
  assert.equal(pairedMemory([[4, 0xe0000000]]), true);
  assert.equal(pairedMemory(null), false);
});

test('the memory screen counts a whole multi-entry body at most once', () => {
  const multi = {...body, entries:[4,8], ops:[[4,0x80640000],[8,0xe0040000]]};
  for (const op of [32, 37, 47, 48, 53, 56, 57, 60, 61])
    assert.ok(multiEntryMemory({...multi, ops:[[4, op * 2**26]]}));
  for (const op of [4, 31, 58, 59, 62, 63])
    assert.equal(multiEntryMemory({...multi, ops:[[4, op * 2**26]]}), false);
  assert.equal(multiEntryMemory({...multi, ops:null}), false);
  const rows = compareBodies([multi, {...multi, entries:[4]}], [], 2, 1);
  const report = summarize({rows, total:20, perTick:1});
  assert.equal(report.multiEntryMemory.percent, 20);
});

test('a new machine profile must retain the exact original paired source and plan', () => {
  const op = (opcode, n, xo = 0) => Array(n).fill(opcode * 2**26 + 2*xo);
  const words = [...op(56,13), ...op(60,6), ...op(4,9,15), ...op(4,6,12), ...op(4,6,14),
    ...op(50,3), ...op(54,3), ...op(14,2), ...op(37,1), ...op(15,1), ...op(19,1)];
  const fixture = direct => {
    const prepared = {planDigest:'f'.repeat(64), codeBytes:direct ? 12 : 10, rust:{large:1}};
    const source = {inputs:'a', cpus:'8-11', result:{guest:{periods:[]}, preparation:{prepared}}};
    const sample = {...body, ops:words.map((w,i) => [4+4*i,w]), digest:'a'.repeat(64),
      ...(direct && {direct, wasmBytes:7})};
    return {scene:'A', builds:['n'], browser:'1', source, rows:[{body:sample, exact:[block]}]};
  };
  const a = fixture(false), b = fixture(true);
  assert.deepEqual(matchDirect(a, b), [a.rows[0], b.rows[0]]);
  for (const change of [
    x => x.source.inputs = 'b', x => x.source.result.preparation.prepared.planDigest = 'a'.repeat(64),
    x => x.rows[0].body.ops[1][1] ^= 1, x => x.rows[0].body.ops[2][0] += 4,
    x => x.rows[0].body.direct = false, x => x.rows[0].body.wasmBytes = 5,
    x => x.rows[0].exact.push(block), x => x.rows.push(x.rows[0])
  ]) {
    const x = fixture(true);
    change(x);
    assert.throws(() => matchDirect(a, x));
  }
});

test('direct machine comparisons require the same edits and installed size in each timing order', () => {
  const prepared = {codeBytes:23456, planDigest:'a'.repeat(64), rust:{digest:'b'.repeat(64)},
    blockInputs:{digest:'c'.repeat(64)}};
  const sample = {guest:{periods:[]}, browser:'1', preparation:{prepared}};
  matchTiming(sample, structuredClone(sample), true);
  for (const change of [p => ++p.codeBytes, p => p.planDigest = 'c'.repeat(64),
    p => p.rust.digest = 'a'.repeat(64), p => delete p.blockInputs]) {
    const timed = structuredClone(sample);
    change(timed.preparation.prepared);
    assert.throws(() => matchTiming(sample, timed, true));
  }
});

test('native attribution reconciles CPU, lifetimes, histograms and missed intervals', () => {
  const data = {version:1, periodNs:1000000, samples:8, overruns:2, dropped:0,
    near:3, far:0, unmatched:5, liveBlocks:2, blocks:[block]};
  assert.equal(nativeWeights(data, 10).ticks, 10);
  for (const invalid of [{dropped:1}, {unmatched:4}, {overruns:19}, {liveBlocks:0},
    {blocks:[{...block, published:6}]}, {blocks:[{...block, ops:[]}]},
    ...[[[0,3],[0,1]], [[2,3]], [[1,2]], [[0,-1],[1,4]]].map(hits =>
      ({blocks:[{...block, near:{...block.near, hits}}]}))])
    assert.throws(() => nativeWeights({...data, ...invalid}, 10));
});

test('unattributed browser CPU stays visible and duplicated identities fail closed', () => {
  const cpu = (ms, functions) => ({all:{cpuProfile:{fragments:{functions}, estimatedMs:{fragment:ms}}}});
  const thread = {...cpu(9,2), periods:[cpu(5,1), cpu(4,2)]};
  const data = {version:1, bodies:[body], unmappedMs:1, unmappedFragments:1};
  browserWeights(data, thread);
  for (const changes of [{bodies:[{...body, periodMs:[6,2]}]}, {unmappedMs:0},
    {bodies:[{...body, name:'bad'}]}, {bodies:[body, body], unmappedFragments:0}])
    assert.throws(() => browserWeights({...data, ...changes}, thread));
  const nodes = ids => ids.map(scriptId => ({callFrame:{scriptId, functionName:name}}));
  const pairs = [[name,0]];
  assert.equal(uniqueNames(pairs, nodes(['one','one']), 'core').get(name), 0);
  for (const ids of [['one','two'], ['core'], [''], []])
    assert.equal(uniqueNames(pairs, nodes(ids), 'core').size, 0);
  assert.throws(() => uniqueNames([...pairs, [name,1]], nodes(['one']), 'core'));
});
