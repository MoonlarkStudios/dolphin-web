// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {RegionLowering, validRepeatGrowth} from './lower.js';
import {RegionPipeline, stages} from './pipeline.js';
import {EdgeSites} from './relocations.js';

const file = new URL('../../compiler/target/wasm32-unknown-unknown/release/region_worker.wasm', import.meta.url);
const worker = new WebAssembly.Module(readFileSync(file));
const locals = [1, 9, 0x7f]; // one parameter and nine i32 locals
const load = [0x20, 0, 0x28, 2, 20, 0x21, 8]; // r0 into local 8
const overwrite = [0x41, 1, 0x21, 8];
const body = (...ops) => Uint8Array.of(...locals, ...ops, 0x0b);
const empty = {fragments:0, changed:0, refused:0, removedLoads:0, foldedAdds:0, inputBytes:0, outputBytes:0};

test('lowering preserves ownership, original relocation order, duplicate sites and independent results', () => {
  const pass = new RegionLowering(worker);
  const branch = [0x41, 1, 0x04, 0x40, 0x0b];
  const fragment = {entry:4, entries:[4, 12], heapBases:[120, 180], layout:33,
    code:body(...branch, ...load, ...overwrite, ...branch),
    relocs:[{kind:'hint', offset:21, likely:true}, {kind:'hint', offset:5, likely:false},
      {kind:'hint', offset:21, likely:false}]};
  const before = structuredClone(fragment);
  const result = pass.lower(fragment);
  assert.notEqual(result, fragment);
  assert.deepEqual(result, {...before, code:body(...branch, ...overwrite, ...branch),
    relocs:before.relocs.map((r, i) => ({...r, offset:i === 1 ? 5 : 14}))});
  const saved = structuredClone(result);
  const totals = pass.report();
  assert.deepEqual(totals, {...empty, fragments:1, changed:1, removedLoads:1,
    inputBytes:fragment.code.length, outputBytes:result.code.length});
  totals.changed = 100;
  assert.equal(pass.lower(result), result);
  const bad = {code:body(...load, ...overwrite, 0xff), relocs:[]};
  assert.equal(pass.lower(bad), bad);
  assert.deepEqual(pass.report(), {...empty, fragments:3, changed:1, refused:2, removedLoads:1,
    inputBytes:fragment.code.length + result.code.length + bad.code.length,
    outputBytes:2 * result.code.length + bad.code.length});
  assert.deepEqual(result, saved);
  assert.deepEqual(fragment, before);
});

test('folded adds compact both zero operands and preserve ordinary arithmetic', () => {
  const pass = new RegionLowering(worker);
  const get = [0x20, 8], add = [0x6a], set = [0x21, 9];
  for (const [left, right, expected] of [
    [get, 1, [...get, 0x41, 1, ...add]],
    [get, 0, get],
    [[0x41, 0], 1, [0x41, 1]]
  ]) {
    const code = body(0x20, 0, ...left, 0x41, right, ...add, ...set, 0x1a);
    const result = pass.lower({code, relocs:[]});
    assert.deepEqual(result.code, body(...expected, ...set));
  }
  assert.equal(pass.report().foldedAdds, 3);
  assert.equal(pass.report().removedLoads, 0);
});

test('an edit callback sees the compacted body after the worker returns and can replace it', () => {
  const input = {relocs:[], code:body(1, 1, ...load, ...overwrite, 0x20, 0, 0x20, 8, 0x41, 1, 0x6a, 0x21, 9, 0x1a)};
  const expected = body(1, 1, ...overwrite, 0x20, 8, 0x41, 1, 0x6a, 0x21, 9);
  const unchanged = {code:body(1), relocs:[]};
  let calls = 0, replacement;
  const pass = new RegionLowering(worker, (fragment, firstEdit) => {
    ++calls;
    assert.equal(firstEdit, locals.length + 2);
    assert.deepEqual(fragment.code, expected);
    // A new job may reuse the worker's private bytes before this callback finishes.
    assert.equal(pass.lower(unchanged), unchanged);
    const code = Uint8Array.of(...fragment.code.subarray(0, firstEdit), 1, ...fragment.code.subarray(firstEdit));
    replacement = {...fragment, code};
    return replacement;
  });
  const result = pass.lower(input);
  assert.equal(calls, 1);
  assert.equal(result, replacement);
  assert.equal(result.code.length, expected.length + 1);
  assert.deepEqual(pass.report(), {fragments:2, changed:1, refused:1, removedLoads:1, foldedAdds:1,
    inputBytes:input.code.length + unchanged.code.length, outputBytes:expected.length + unchanged.code.length});
});

test('unknown operations, reads, invalid locals and relocations inside edits retain the original fragment', () => {
  const pass = new RegionLowering(worker);
  for (const fragment of [
    {code:body(...load, ...overwrite, 0xff), relocs:[]},
    {code:body(...load, 0x20, 8, 0x1a, ...overwrite), relocs:[]},
    {code:Uint8Array.of(0, ...load, ...overwrite, 0x0b), relocs:[]},
    {code:body(...load, ...overwrite), relocs:[{offset:4}]}
  ]) {
    const before = structuredClone(fragment);
    assert.equal(pass.lower(fragment), fragment);
    assert.deepEqual(fragment, before);
  }
  assert.equal(pass.report().refused, 4);
});

test('all storage tiers accept duplicate offsets and refuse oversize inputs before copying', () => {
  const pass = new RegionLowering(worker);
  for (const [length, count] of [[4096,256], [4097,0], [32,257], [32768,2048], [32769,0],
    [32,2049], [262144,16384], [262145,0], [32,16385]]) {
    const code = new Uint8Array(length).fill(1); // nop padding
    code.set([...locals, ...load, ...overwrite]);
    code[length - 1] = 0x0b;
    const fragment = {code, relocs:Array.from({length:count}, () => ({offset:length - 1}))};
    const result = pass.lower(fragment);
    if (length > 262144 || count > 16384) {
      assert.equal(result, fragment);
    } else {
      assert.equal(result.code.length, length - load.length);
      assert.equal(result.relocs.length, count);
      assert.ok(result.relocs.every(r => r.offset === result.code.length - 1));
    }
  }
  const {lower_v1:lower} = new WebAssembly.Instance(worker, {region:{
    read:() => assert.fail('invalid size read input'), publish:() => assert.fail('invalid size published')
  }}).exports;
  for (const [length, count] of [[0,0], [262145,0], [1,16385], [-1,0], [1,-1]])
    assert.equal(lower(length, count), 0);
});

test('invalid fragment fields fail before starting a job', () => {
  const pass = new RegionLowering(worker);
  const code = body(...load, ...overwrite);
  for (const offset of [-1, 0.5, NaN, code.length, 2 ** 32, '3', undefined])
    assert.throws(() => pass.lower({code, relocs:[{offset}]}), /relocation/);
  assert.throws(() => pass.lower({code, relocs:null}), /fragment/);
  assert.throws(() => pass.lower({code:[...code], relocs:[]}), /fragment/);
  assert.deepEqual(pass.report(), empty);
});

// A tiny Wasm worker lets us test old and new publication signatures and
// failures the real worker should never produce.
function fixture(entry, arity, ...ops) {
  const length = n => n < 128 ? [n] : [n & 127 | 128, n >>> 7];
  const section = (id, ...payload) => [id, ...length(payload.length), ...payload];
  const name = text => [text.length, ...Buffer.from(text)];
  const type = (args, results) => [0x60, args, ...Array(args).fill(0x7f), results, ...Array(results).fill(0x7f)];
  const fn = [0, ...ops.flat(), 0x0b];
  return new WebAssembly.Module(Uint8Array.of(
    0, 97, 115, 109, 1, 0, 0, 0,
    ...section(1, 3, ...type(2, 0), ...type(arity, 0), ...type(2, 1)),
    ...section(2, 2, ...name('region'), ...name('read'), 0, 0, ...name('region'), ...name('publish'), 0, 1),
    ...section(3, 1, 2), ...section(5, 1, 0, 1),
    ...section(7, 2, ...name('memory'), 2, 0, ...name(entry), 0, 2),
    ...section(10, 1, ...length(fn.length), ...fn)
  ));
}

function constant(n) {
  const bytes = [0x41];
  while (n < -64 || n > 63) {
    bytes.push((n & 127) | 128);
    n >>= 7;
  }
  return [...bytes, n & 127];
}
const call = (index, ...args) => [...args.flatMap(constant), 0x10, index];

test('bad pointers, counts, sites and protocol violations retire the worker without reporting edits', () => {
  const read = call(0, 8, 32);
  const publish = call(1, 8, 8, 32, 1, 0, 3);
  const fragment = {code:body(...load, ...overwrite), relocs:[{offset:0}]};
  const moveSite = [...constant(32), ...constant(8), 0x36, 2, 0];
  for (const [reason, ...ops] of [
    [/buffers/, call(0, 0, 32)], [/buffers/, call(0, -1, 32)], [/buffers/, call(0, 8, 31)],
    [/buffers/, call(0, 8, 16)], [/read/, read, read], [/publication/, publish],
    [/publication/, read, publish, publish], [/status/, read], [/status/, read, publish, ...constant(0), 0x0f],
    [/relocation/, read, moveSite, publish],
    [/result/, read, call(1, 9, 8, 32, 1, 0, 3)],
    [/result/, read, call(1, 8, 8, 36, 1, 0, 3)],
    [/result/, read, call(1, 8, 15, 32, 1, 0, 3)],
    [/result/, read, call(1, 8, 8, 32, 0, 0, 3)],
    [/result/, read, call(1, 8, 8, 32, 2, 0, 3)],
    [/result/, read, call(1, 8, 8, 32, 1, -1, 3)],
    [/result/, read, call(1, 8, 8, 32, 1, 0, 0)],
    [/result/, read, call(1, 8, 8, 32, 1, 0, 8)]
  ]) {
    const module = fixture('lower_v1', 6, ...ops, constant(1));
    const pass = new RegionLowering(module, () => assert.fail('premature callback'));
    assert.throws(() => pass.lower(fragment), reason);
    assert.throws(() => pass.lower(fragment), /worker failed/);
    assert.deepEqual(pass.report(), empty);
  }
});

test('forwarding can expand a full input tier without corrupting its last relocation', () => {
  const head = [
    9, 3, 0x7f, 2, 0x7e, 1, 0x7c, 1, 0x7f, 32, 0x7f, 16, 0x7c, 3, 0x7f, 4, 0x7b, 2, 0x7f,
    0x20, 0, 0x2d, 0, 1, 0x41, 2, 0x71, 4, 0x40, 0x41, 1, 0x0f, 0x0b,
    0x20, 0, 0x28, 2, 4, 0x21, 56, 0x20, 0, 0x28, 2, 4, 0x21, 57, 0x20, 0, 0x28, 2, 12, 0x21, 58,
    2, 0x40, 3, 0x40, 2, 0x40, 2, 0x40, 2, 0x40,
    0x20, 56, 0x41, 4, 0x6b, 0x41, 2, 0x78, 0x0e, 2, 0, 1, 2, 0x0b,
    ...load, 0x0c, 0, 0x0b, ...load
  ];
  const tail = [0x10, 0x80, 0x80, 0x80, 0x80, 0, 0x0b, 0x0b, 0x0b, 0x41, 0, 0x0b];
  const pass = new RegionLowering(worker, undefined, 'forward');
  for (const length of [4096, 32768, 262144]) {
    const code = new Uint8Array(length).fill(1);
    code.set(head);
    code.set(tail, length - tail.length);
    const offset = length - tail.length + 1;
    const relocs = Array.from({length:length / 16}, () => ({offset}));
    const result = pass.lower({code, relocs});
    assert.equal(result.code.length, length + 3);
    assert.deepEqual([...result.code.slice(-tail.length)], tail);
    assert.ok(result.relocs.every(r => r.offset === offset + 3));
  }
  assert.equal(pass.report().forwarded, 3);
});

// The synthetic worker writes its result at 8 and updates the sorted
// u32 offset table in place. Keep old publication arities in use too.
function candidate(pass, {length, probe = 5, tables = 0, forwarded = 0, ptr = 32,
  repeats = 0, carried = 0, words = 0, edges = 0, escapes = 0, swaps = 0, moves = [], writes = []}) {
  const store = (addr, value) => [...constant(addr), ...constant(value), 0x3a, 0, 0];
  const extra = pass === 'swap' || swaps ? [repeats, carried, words, edges, escapes, swaps] :
    pass === 'escape' || escapes ? [repeats, carried, words, edges, escapes] :
    pass === 'word' || words ? [repeats, carried, words] :
    pass === 'repeat' || repeats || carried ? [repeats, carried] : [];
  return fixture(pass + '_v1', 10 + extra.length, call(0, 8, ptr),
    ...writes.map(([at, byte]) => store(8 + at, byte)),
    ...moves.map((offset, i) => store(ptr + i * 4, offset)),
    call(1, 8, length, ptr, 0, 0, probe, 0, 0, tables, forwarded, ...extra), constant(1));
}

test('swapped loads require a common mask, exact four-byte operations and both offset shifts', () => {
  const frame = [9,3,127,2,126,1,124,1,127,32,127,16,124,3,127,4,123,2,127];
  const setup = [0x41,0x83,0x84,4,0xfd,0x11,0x21,65];
  const labels = [2,0x40,3,0x40,2,0x40];
  const word = [0x28,0,0,0x21,2,0x20,2,0x41,8,0x77,0x41,0xff,0x81,0xfc,7,0x71,
    0x20,2,0x41,8,0x78,0x41,0x80,0xfe,0x83,0x78,0x71,0x72];
  const vector = [0xfd,0x5c,0,0,0x22,66,0xfd,0x1b,0,0x21,2,0x20,66,
    0x20,65,0xfd,0x80,2,0xfd,0x1b,0];
  const code = Uint8Array.of(...frame,4,...labels,4,...word,4,...word,4);
  const output = Uint8Array.of(10,...frame.slice(1),2,123,4,...setup,...labels,4,...vector,4,...vector,4);
  const relocs = [19,26,55,55,84].map(offset => ({kind:'hint', offset}));
  const options = {length:output.length, ptr:128, swaps:2, probe:37, moves:[21,36,58,58,80]};
  const run = (change, bytes = output) => {
    const module = candidate('swap', {...options, ...change, writes:[...bytes.entries()]});
    return new RegionLowering(module, undefined, 'swap').lower({code, relocs});
  };
  const result = run({});
  assert.deepEqual(result.code, output);
  assert.deepEqual(result.relocs.map(r => r.offset), options.moves);
  for (const at of [0,17,19,20,23,29,32,38,42,45,47,51,53,56,60,68,79])
    assert.throws(() => run({}, output.with(at, output[at] ^ 1)));
  for (const change of [{swaps:1}, {swaps:3}, {probe:59}, {escapes:1}, {length:80},
    {moves:[21,36,58,59,80]}, {moves:[21,36,58,58,79]}]) assert.throws(() => run(change));
});

test('escape checks preserve the original branch, range operands, first probe and each offset', () => {
  const code = Uint8Array.of(1, 1, 0x21,63,0x0c,6,0x0b, 1, 0x21,63,0x0c,1,0x0b, 1);
  const relocs = [{offset:13}, {offset:7}, {offset:1}, {offset:7}];
  const guard = label => [0x20,56,0x41,4,0x6b,0x41,0x80,1,0x4b,0x0d,label];
  const output = [...code.slice(0,4), ...guard(5), ...code.slice(4,10), ...guard(0), ...code.slice(10)];
  const options = {length:output.length, probe:13, ptr:80, escapes:2, moves:[1,18,18,35]};
  function run(change, bytes = output) {
    const mod = candidate('escape', {...options, ...change, writes:[...bytes.entries()]});
    return new RegionLowering(mod, undefined, 'escape').lower({code, relocs});
  }
  const valid = run({});
  assert.deepEqual([...valid.code], output);
  assert.deepEqual(valid.relocs.map(r => r.offset), [35,18,1,18]);
  for (const change of [{escapes:0}, {escapes:1}, {escapes:3}, {probe:14}, {probe:30},
    {edges:1}, {carried:1}, {length:35}, {moves:[1,18,18,34]}, {moves:[1,17,17,35]}])
    assert.throws(() => run(change));
  for (let i = 0; i < output.length; ++i) assert.throws(() => run({}, output.with(i, 0x7f)));
});

test('edge hints identify the expired exit and the first taken-edge probe', () => {
  const old = new Uint8Array(80);
  old.set([0x0d, 4], 24);
  const suffix = [0x0d,0, 0x20,57, 0x0d,1, 0x0c,2, 0x0b, 0x41,4, 0x41,8, 0x20,57, 0x1b,
    0x22,57, 0x21,56, 0x0c,4, 0x0b];
  const bytes = new Uint8Array(62);
  bytes.set(suffix, 6);
  const sites = new EdgeSites();
  assert.ok(sites.accept('hint', 18, old, bytes, 6));
  assert.ok(sites.accept('heap', 18, old, bytes, 42));
  assert.ok(sites.complete(18, 1, 10));
  assert.ok(!sites.complete(18, 1, 11));
  assert.ok(!sites.complete(18, 2, 10));
  assert.ok(!new EdgeSites().accept('import', 18, old, bytes, 6));
  assert.ok(!new EdgeSites().accept('hint', 18, old, bytes.with(13, 1), 6));
  const cold = Uint8Array.of(...bytes.slice(0, 12), 0x41,8,0x22,57,0x21,56, ...bytes.slice(12));
  assert.ok(new EdgeSites().accept('hint', 18, old, cold, 6));
  assert.ok(!new EdgeSites().accept('hint', 18, old, cold.with(13, 4), 6));
  for (const i of [0,1,3,4,5,6,7,8,14,15,17,19,21,22]) {
    const changed = bytes.with(6 + i, 0x7f);
    assert.ok(!new EdgeSites().accept('hint', 18, old, changed, 6));
  }
});

test('word publications account for each displaced heap and import pair', () => {
  const code = new Uint8Array(80);
  code.set([0x20, 9], 5);
  const relocs = [{offset:60, kind:'import'}, {offset:24, kind:'hint'}, {offset:32, kind:'heap'},
    {offset:32, kind:'heap'}, {offset:75, kind:'hint'}];
  const options = {length:73, ptr:96, words:1, moves:[15,23,23,54,68]};
  const run = (change, sites = relocs) => {
    const mod = candidate('word', {...options, ...change});
    return new RegionLowering(mod, undefined, 'word').lower({code, relocs:sites});
  };
  assert.deepEqual(run({}).relocs.map(r => r.offset), [54,15,23,23,68]);
  for (const change of [{length:72}, {words:0}, {words:2}, {probe:4}, {forwarded:1},
    {moves:[14,23,23,54,68]}, {moves:[15,23,24,54,68]}, {moves:[15,23,23,52,68]},
    {moves:[15,23,23,54,69]}, {moves:[12,20,20,54,68]}])
    assert.throws(() => run(change));
  for (const i of [0,1,2]) assert.throws(() => run({}, relocs.with(i, {...relocs[i], kind:'call'})));
});

test('table publications report packed comparisons and reject missing or crossed edits', () => {
  const fragment = {code:body(0x41, 1, 0x0e, 1, 0, 0, 1, 1, 1, 1, 1, 1, 1), relocs:[]};
  const options = {length:11, tables:6, writes:[[10, 0x0b]]};
  const lower = change => new RegionLowering(candidate('tables', {...options, ...change}), undefined, 'tables');
  const pass = lower();
  assert.deepEqual(pass.lower(fragment).code, body(0x41, 1, 0x0e, 1, 0, 0, 1));
  assert.deepEqual(pass.report(), {...empty, fragments:1, changed:1, tables:6, inputBytes:17, outputBytes:11});
  for (const change of [{tables:0}, {tables:5}, {tables:7}, {forwarded:1}, {length:17}, {probe:4}])
    assert.throws(() => lower(change).lower(fragment), /result|table/);
});

test('forward publications grow rightward and preserve original order and duplicate offsets', () => {
  const options = {length:17, forwarded:2, moves:[5, 10, 14, 14],
    writes:[[7, 2], [8, 0x40], [9, 0x0b], [13, 1], [14, 1], [15, 1], [16, 0x0b]]};
  for (const branch of [[0x41, 1, 0x0d, 0], [1, 1, 0x0c, 0]]) {
    const fragment = {code:body(...branch, 1, 1, 1, 1, 1, 1),
      relocs:[11, 5, 11, 7].map((offset, id) => ({offset, id}))};
    const original = structuredClone(fragment);
    const module = candidate('forward', options);
    const pass = new RegionLowering(module, (result, at) => {
      assert.equal(at, 5);
      assert.equal(result.code[at], branch[2]);
      return result;
    }, 'forward');
    assert.deepEqual(pass.lower(fragment), {code:body(...branch, 2, 0x40, 0x0b, 1, 1, 1, 1, 1, 1),
      relocs:[14, 5, 14, 10].map((offset, id) => ({offset, id}))});
    assert.deepEqual(fragment, original);
    assert.deepEqual(pass.report(), {...empty, fragments:1, changed:1, forwarded:2, inputBytes:14, outputBytes:17});
  }
});

test('forward rejects invalid growth, buffer overlap and inconsistent movement', () => {
  const fragment = {code:body(0x41, 1, 0x0d, 0, 1, 1, 1, 1, 1, 1),
    relocs:[8, 8, 11].map(offset => ({offset}))};
  for (const change of [
    {forwarded:0}, {tables:1}, {repeats:1}, {carried:1}, {length:11}, {length:14}, {length:16}, {length:20},
    {length:206, forwarded:64, ptr:256}, {ptr:24}, {probe:4},
    {moves:[7, 7, 11]}, {moves:[8, 9, 12]}, {moves:[10, 10, 12]}, {moves:[12, 12, 15]}
  ]) {
    const module = candidate('forward', {length:17, forwarded:1, ...change});
    const pass = new RegionLowering(module, undefined, 'forward');
    assert.throws(() => pass.lower(fragment), /result|branch|relocation/);
    assert.deepEqual(pass.report(), {...empty, forwarded:0});
  }
});

test('pipeline probes use the final changed body, and failed instrumentation poisons the report', () => {
  const input = {code:body(...load, ...overwrite), relocs:[]};
  const unchanged = {code:body(1), relocs:[]};
  const before = structuredClone(input);
  let calls = 0;
  const pipeline = new RegionPipeline(worker, (fragment, at, pass) => {
    assert.equal(pass, 'registers');
    assert.equal(fragment.code[at], 0x41);
    assert.throws(() => pipeline.report(), /unavailable/);
    ++calls;
    return fragment;
  });
  assert.deepEqual(pipeline.lower(input).code, body(...overwrite));
  assert.equal(pipeline.lower(unchanged), unchanged);
  assert.equal(calls, 1);
  assert.deepEqual(input, before);
  const report = pipeline.report();
  assert.deepEqual(report.stages.map(s => s.pass), stages);
  assert.equal(report.changed, 1);
  assert.equal(report.refused, 1);
  report.stages[0].changed = 99;
  assert.equal(pipeline.report().stages[0].changed, 0);
  const failed = new RegionPipeline(worker, () => { throw Error('counter failure'); });
  assert.throws(() => failed.lower(input), /counter failure/);
  assert.throws(() => failed.lower(unchanged), /unavailable/);
  assert.throws(() => failed.report(), /unavailable/);
});

test('repeat growth bounds combine all changed fragments and allow zero carried loads', () => {
  for (const args of [[5, 1, 1, 0], [18, 1, 1, 32], [325, 2, 65, 0], [2304, 2, 128, 4096]])
    assert.equal(validRepeatGrowth(...args), true);
  for (const args of [[4, 1, 1, 0], [19, 1, 1, 0], [5, 2, 1, 0], [645, 2, 129, 0],
    [10, 2, 2, -1], [10, 2, 2, 65], [10, 2, 2], [10, 2, 2, '0'], [10, 2, 2, 0.5]])
    assert.equal(validRepeatGrowth(...args), false);
});

test('repeat publishes a loop backedge and shifts later relocations around both insertions', () => {
  for (const [branch, prefix, carried] of [[0x0c, [1, 1], 0], [0x0d, [0x41, 1], 32]]) {
    const fragment = {code:body(1, 1, ...prefix), relocs:[7, 3, 7, 5].map((offset, id) => ({offset, id}))};
    const original = structuredClone(fragment);
    const inserted = [3, 0x40, ...prefix, branch, 0, 0x0b];
    const module = candidate('repeat', {length:13, probe:9, repeats:1, carried, moves:[3, 7, 12, 12],
      writes:[...inserted, 0x0b].map((byte, i) => [5 + i, byte])});
    const probes = [];
    const pass = new RegionLowering(module, (result, at) => {
      probes.push(at);
      return result;
    }, 'repeat');
    for (let i = 0; i < 2; ++i) {
      assert.deepEqual(pass.lower(fragment), {code:body(1, 1, ...inserted),
        relocs:[12, 3, 12, 7].map((offset, id) => ({offset, id}))});
    }
    assert.deepEqual(probes, [9, 9]);
    assert.deepEqual(fragment, original);
    assert.deepEqual(pass.report(), {...empty, fragments:2, changed:2, repeats:2, carried:2 * carried,
      inputBytes:16, outputBytes:26});
  }
});

test('repeat rejects invalid counts, malformed backedges and inconsistent movement', () => {
  const fragment = {code:body(1, 1, 1, 1), relocs:[4, 4, 5].map(offset => ({offset}))};
  const writes = [[9, 0x0c], [10, 0], [11, 0x0b]];
  for (const [reason, change] of [
    [/result/, {repeats:0}], [/result/, {forwarded:1}], [/result/, {carried:-1}], [/result/, {carried:33}],
    [/result/, {length:12}], [/result/, {length:27, ptr:40}], [/result/, {length:333, repeats:65, ptr:352}],
    [/result/, {ptr:16}], [/branch/, {probe:8}], [/branch/, {probe:12}],
    [/branch/, {writes:[...writes, [9, 0x0e]]}], [/branch/, {writes:[...writes, [10, 1]]}],
    [/branch/, {writes:[...writes, [11, 1]]}], [/relocation/, {moves:[3, 3, 5]}],
    [/relocation/, {moves:[4, 5, 6]}], [/relocation/, {moves:[5, 5, 5]}],
    [/relocation/, {moves:[5, 5, 7]}]
  ]) {
    const module = candidate('repeat', {length:13, probe:9, repeats:1, writes, ...change});
    const pass = new RegionLowering(module, () => assert.fail('premature callback'), 'repeat');
    assert.throws(() => pass.lower(fragment), reason);
    assert.deepEqual(pass.report(), {...empty, repeats:0, carried:0});
  }
});
