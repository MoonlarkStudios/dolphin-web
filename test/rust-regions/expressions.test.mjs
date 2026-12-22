// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {expressionBinder, expressionCompiler} from './expressions.js';
import {blockPass} from './live-blocks.js';

const examples = new URL('../../compiler/target/wasm32-unknown-unknown/release/examples/', import.meta.url);
const wasm = name => new WebAssembly.Module(readFileSync(new URL(name + '.wasm', examples)));
const census = wasm('region_census'), analysis = wasm('analysis_worker');
const entry = 0x80001000, address = [0x80, 0xa0, 0x80, 0x80, 0x78];
const words = [0x38630007, 0x4bfffffc]; // addi r3,r3,7 followed by b -4

// FNV-1a over the full synthetic range, including any unclaimed words.
function regionHash(read, [[start, end]]) {
  let hash = 0xcbf29ce484222325n;
  for (let pc = start; pc < end; pc += 4) {
    const word = read(pc);
    if (word === undefined) return null;
    for (const shift of [24, 16, 8, 0])
      hash = BigInt.asUintN(64, (hash ^ BigInt((word >>> shift) & 255)) * 0x100000001b3n);
  }
  return hash.toString(16).padStart(16, '0');
}

test('carved continuations take precedence over their missing source hashes', () => {
  const reasons = [];
  const createCensus = () => ({
    instrumentSelection(owner, reason) {
      reasons.push(reason);
      return owner;
    }
  });
  const core = {_DolphinWeb_AotAnalysisForTest:() => 0};
  const pass = blockPass(core, {}, {mode:'hits', createCensus, census, analysis});
  const entry = 0x80000000, plan = {entry, ranges:[[entry, entry + 8]], hash:null};
  const fragments = [0, 1].map(() => ({entry, entries:[entry], code:new Uint8Array(32)}));
  for (const fragment of fragments) pass.capture(core, plan, {entry, fragment});
  pass.remember(plan, {fragment:fragments[0]});
  assert.deepEqual(pass.rewrite(fragments), fragments);
  assert.deepEqual(reasons, ['range', 'secondary']);
});

function fixture(pair = false, {gap = false, tail = 0, forward = false} = {}) {
  const source = [...words];
  const entries = [entry];
  let table = [1, 0, 1];
  if (pair) {
    if (gap) source.push(0x60000000);
    entries.push(entry + source.length * 4);
    source.push(...words);
    if (forward) source[1] = 0x48000000 | (entries[1] - entry - 4);
    table = gap ? [4, 0, 2, 2, 1, 2] : [3, 0, 2, 1, 2];
  }
  for (let i = 0; i < tail; ++i) source.push(words[i % 2]);
  const ranges = [[entry, entry + 4 * source.length]];
  const hash = regionHash(pc => source[(pc - entry) / 4], ranges);
  const key = {compilerVersion:0x72c00025, codegenMask:0x48270000, layout:0x225b3795, heapBases:[256, 1024]};
  // The same synthetic dispatcher, body and budget exit as expression_tests.rs.
  const second = address.with(0, gap ? 0x8c : 0x88);
  const body = (target, loop, direct = false) => [
    0x20, 0, 0x28, 2, 32, 0x21, 11, 0x20, 0, 0x20, 11, 0x41, 7, 0x6a, 0x21, 11, 0x1a,
    0x20, 0, 0x41, ...target, 0x21, 57, 0x1a, 0x20, 0, 0x20, 11, 0x36, 2, 32,
    0x20, 57, 0x21, 56, 0x20, 58, 0x41, 2, 0x6b, 0x22, 58, 0x41, 0, 0x4c, 0x0d, loop + 1,
    ...(direct ? [0x20, 56, 0x41, ...target, 0x46, 0x0d, 0] : []),
    0x41, 0, 0x21, 63, 0x0c, loop, 0x0b
  ];
  const code = Uint8Array.of(
    9, 3, 0x7f, 2, 0x7e, 1, 0x7c, 1, 0x7f, 32, 0x7f, 16, 0x7c, 3, 0x7f, 4, 0x7b, 2, 0x7f,
    0x20, 0, 0x2d, 0, 0xf5, 5, 0x41, 2, 0x71, 4, 0x40, 0x41, 1, 0x0f, 0x0b,
    0x20, 0, 0x28, 2, 0, 0x21, 56, 0x20, 0, 0x28, 2, 0, 0x21, 57, 0x20, 0, 0x28, 2, 0xf0, 5, 0x21, 58,
    2, 0x40, 3, 0x40, 2, 0x40, 2, 0x40, ...(pair ? [2, 0x40] : []),
    0x20, 56, 0x41, ...address, 0x6b, 0x41, 2, 0x78, 0x0e, ...table, 0x0b,
    ...body(forward ? second : address, entries.length, forward), ...(pair ? body(second, 1) : []),
    0x0b, 0x0b, 0x41, 0, 0x0b);
  const relocs = [];
  code.forEach((op, offset) => { if (op === 0x0d) relocs.push({kind:'hint', offset, likely:false}); });
  const fragment = {entry, entries, code, relocs, layout:key.layout, heapBases:key.heapBases.slice()};
  const packet = new Uint32Array(8 + entries.length * 29);
  packet.set([0x31414e41, packet.length, entry, key.codegenMask, key.layout,
    parseInt(hash.slice(8), 16), parseInt(hash.slice(0, 8), 16), entries.length]);
  for (const [i, pc] of entries.entries()) {
    const at = 8 + i * 29;
    packet.set([pc, pc + 8, 2, 0, 2], at);
    packet.set([pc, words[0], 1, 0x940, 0xffffffff, 8, 8], at + 5);
    packet.set([pc + 4, source[(pc - entry) / 4 + 1], 1, 0x942,
      forward && i === 0 ? entries[1] : pc], at + 17);
  }
  const result = {entry, fragment, packet, hash, ranges};
  const host = {
    identity:() => key,
    readWords:(at, n) => at === entry && n === source.length ? source : null,
    regionHash,
    translate:async () => result
  };
  const bind = () => expressionBinder(census, analysis, host);
  return {key, host, bind, result, fragment, packet, source};
}

test('browser handoff and Node oracle make the same independent replacement', async () => {
  assert.doesNotMatch(readFileSync(new URL('./expressions.js', import.meta.url), 'utf8'), /\bnode:/);
  const {host, bind, result, fragment} = fixture();
  const before = structuredClone(result);
  const owner = {...fragment, entries:fragment.entries.slice()};
  const input = Uint32Array.from(words);
  const compile = bind()(result, input);
  input.fill(0);
  const changed = compile(owner);
  assert.deepEqual(changed.edits.map(edit => edit.pc), [entry]);
  assert.notDeepEqual(changed.fragment.code, fragment.code);
  assert.equal(changed.fragment.code[changed.fragment.relocs[0].offset], 0x0d);
  const job = await expressionCompiler(census, analysis, host)(words);
  assert.equal(job.fragment, fragment);
  assert.deepEqual(job.compile(owner), changed);
  changed.fragment.code.fill(0);
  changed.fragment.relocs[0].likely = true;
  changed.fragment.heapBases.fill(0);
  assert.deepEqual(compile(owner), job.compile(owner));
  assert.deepEqual(result, before);
});

test('only complete, bounded primary translations bind', () => {
  const {result, bind} = fixture();
  const capture = bind();
  for (const invalid of [[], new Uint32Array(257), new Int32Array(words), [words[0], -1], words.with(1, 0)])
    assert.equal(capture(result, invalid), null);
  for (const change of [
    r => r.ranges.push([entry + 8, entry + 12]), r => r.ranges[0][1] -= 4,
    r => r.continuations = [{}], r => r.resume = true, r => r.codeChanged = true,
    r => r.packet[0]++, r => r.packet[5]++, r => r.packet[25] = entry, r => r.packet[26]++,
    r => r.packet[16] |= 4096, r => r.packet = r.packet.slice(0, -1),
    r => r.fragment.layout++, r => r.fragment.heapBases[0] += 4,
    r => r.fragment.relocs[0].kind = 'unknown', r => r.fragment.relocs[0].offset = r.fragment.code.length
  ]) {
    const copy = structuredClone(result);
    change(copy);
    assert.equal(capture(copy, words), null);
  }
});

test('reject partial owners and altered original objects, even with an intact claimant', () => {
  for (const change of [
    f => f.key.heapBases[1] += 4, f => f.key.codegenMask++, f => f.packet[19]++,
    f => f.fragment.code[0]++, f => f.fragment.code = f.fragment.code.slice(),
    f => f.fragment.relocs[0].likely = true, f => f.fragment.relocs = f.fragment.relocs.slice(),
    f => f.fragment.relocs[0] = {...f.fragment.relocs[0]},
    f => f.fragment.heapBases[0] += 4, f => f.result.ranges[0][1] -= 4
  ]) {
    const f = fixture(), {fragment} = f;
    const compile = f.bind()(f.result, words);
    const owner = {...fragment, entries:[entry], heapBases:fragment.heapBases.slice()};
    assert.equal(compile({...owner, entries:[]}), null);
    assert.equal(compile({...owner, code:fragment.code.slice()}), null);
    assert.equal(compile({...owner, relocs:fragment.relocs.slice()}), null);
    assert.equal(compile({...owner, heapBases:[512, 1024]}), null);
    change(f);
    assert.equal(compile(owner), null);
  }
});

test('check current words and session after generation and across awaited translation', async () => {
  const {key, host, bind, result, fragment} = fixture();
  let reads = 0;
  host.readWords = () => Uint32Array.from(++reads === 2 ? words.with(1, 0) : words);
  assert.equal(bind()(result, words)(fragment), null);
  assert.equal(reads, 2);
  host.translate = async () => {
    key.heapBases[0] += 4;
    fragment.heapBases[0] += 4;
    return result;
  };
  assert.equal(await expressionCompiler(census, analysis, host)(words), null);
});

test('one batch preserves individual edits and refusals in discovery order', async () => {
  for (const refused of [[], [0], [1], [0, 1]]) {
    const {host, bind, result, fragment, packet, source} = fixture(true);
    // The scanner still sees both candidates. A guard excludes the
    // corresponding analyzer row from the Rust expression emitter.
    for (const index of refused) packet[11 + 29 * index] = 1;
    const expected = bind()(result, source)(fragment);
    const accepted = fragment.entries.filter((_, i) => !refused.includes(i));
    assert.deepEqual(expected?.edits.map(e => e.pc) ?? [], accepted);
    for (const snapshot of [false, true]) for (const verify of [false, true]) {
      const calls = [];
      const capture = expressionCompiler(census, analysis, {...host, batch:true, verify, source:snapshot,
        onBatch:counts => calls.push(counts)});
      const job = await capture(source);
      assert.deepEqual(job.compile(fragment), expected);
      assert.deepEqual(calls, [{slots:2, candidates:2, emitted:accepted.length}]);
    }
  }
});

test('only snapshot batches can leave gaps and tails, without inventing candidate blocks', () => {
  for (const gap of [false, true]) {
    const {host, result, fragment, source, packet} = fixture(true, {gap, tail:gap ? 251 : 252});
    assert.equal(source.length, 256);
    assert.throws(() => expressionBinder(census, analysis, {...host, source:true}), /options/);
    for (const batch of [false, true])
      assert.equal(expressionBinder(census, analysis, {...host, batch})(result, source), null);
    const calls = [];
    const bind = expressionBinder(census, analysis, {...host, batch:true, source:true, verify:true,
      onBatch:counts => calls.push(counts)});
    const compile = bind(result, Uint32Array.from(source));
    assert.equal(compile({...fragment, entries:[entry]}), null);
    assert.deepEqual(compile(fragment).edits.map(e => e.pc), fragment.entries);
    packet[11] = 1;
    assert.equal(compile(fragment), null);
    assert.deepEqual(bind(result, source)(fragment).edits.map(e => e.pc), [fragment.entries[1]]);
    packet[40] = 1;
    assert.equal(bind(result, source)(fragment), null);
    assert.deepEqual(calls, [2, 1, 0].map(emitted => ({slots:2, candidates:2, emitted})));
  }
  const {host, result, source} = fixture(false, {tail:255});
  assert.equal(expressionBinder(census, analysis, {...host, batch:true, source:true})(result, source), null);
});

test('snapshot unclaimed words are part of the original hash and both live reads', () => {
  for (const index of [2, 6]) for (const after of [false, true]) {
    const {host, result, source, fragment} = fixture(true, {gap:true, tail:2});
    let calls = 0;
    const bind = expressionBinder(census, analysis, {...host, batch:true, source:true, onBatch() {
      ++calls;
      if (after) source[index] ^= 1;
    }});
    assert.equal(bind(result, source.with(index, source[index] ^ 1)), null);
    const compile = bind(result, source);
    if (!after) source[index] ^= 1;
    assert.equal(compile(fragment), null);
    assert.equal(calls, Number(after));
  }
});

test('snapshot blocks require distinct starts and bounded ordered operations matching the source', () => {
  const {host, result, source} = fixture(true, {gap:true, tail:2});
  const bind = expressionBinder(census, analysis, {...host, batch:true, source:true});
  for (const change of [
    r => r.packet[43]++, r => r.packet[42] += 2, r => r.packet[54] -= 4,
    r => r.packet[41]++, r => r.packet[41]--, r => r.packet[45] |= 4096,
    r => r.packet[37] = r.fragment.entries[1] = entry + 8,
    r => {
      r.fragment.entries[1] = entry;
      r.packet.copyWithin(37, 8, 37);
    }
  ]) {
    const copy = structuredClone(result);
    change(copy);
    assert.equal(bind(copy, source), null);
  }
});

test('opaque rows never trigger a call alone, and mutated sources cannot claim a batch', () => {
  const {host, result, fragment, source} = fixture(true);
  const calls = [];
  const bind = expressionBinder(census, analysis, {...host, batch:true, verify:true,
    onBatch:counts => {
      calls.push(counts);
      fragment.heapBases[0] += 4;
    }});
  const {code, relocs} = fragment;
  // One cycle falls outside the scanner's expression templates.
  for (const {offset} of relocs) code[offset - 7] = 1;
  assert.equal(bind(result, source)(fragment), null);
  assert.deepEqual(calls, []);
  code[relocs[1].offset - 7] = 2;
  assert.equal(bind(result, source)(fragment), null);
  assert.deepEqual(calls, [{slots:2, candidates:1, emitted:1}]);
});

test('pairs preserve the separately emitted successor and all original intervals', () => {
  const {host, result, source, fragment} = fixture(true, {forward:true, gap:true});
  const calls = [];
  const options = {...host, batch:true, source:true, paths:true, onBatch:counts => calls.push(counts)};
  for (const disabled of [{source:false}, {batch:false}, {paths:1}])
    assert.throws(() => expressionBinder(census, analysis, {...options, ...disabled}), /options/);
  const baseline = expressionBinder(census, analysis, {...host, batch:true, source:true})(result, source)(fragment);
  for (const verify of [false, true]) {
    const {edits} = expressionBinder(census, analysis, {...options, verify})(result, source)(fragment);
    const intervals = rows => rows.map(({pc, start, end}) => [pc, start, end]);
    assert.deepEqual(intervals(edits), intervals(baseline.edits));
    const [a, b] = edits;
    assert.equal(a.successor, entry + 12);
    assert.deepEqual([...a.bytes.subarray(a.inline - 2, a.inline)], [4, 0x40]);
    assert.notDeepEqual(a.bytes, baseline.edits[0].bytes);
    assert.deepEqual(b, baseline.edits[1]);
  }
  assert.deepEqual(calls, Array(2).fill({slots:2, candidates:2, emitted:2}));
  result.packet[40] = 1; // The guard leaves B under C++ control.
  const partial = expressionBinder(census, analysis, {...options, verify:true})(result, source)(fragment);
  assert.deepEqual(partial.edits, [baseline.edits[0]]);
});

function interceptBatch(t, tag, corrupt) {
  // Intercept only the real worker's publications. Keep the scanner
  // and individual emitter independent of faults in the batch output.
  const Instance = WebAssembly.Instance;
  t.mock.method(WebAssembly, 'Instance', function(module, imports) {
    if (module !== analysis) return new Instance(module, imports);
    const instance = new Instance(module, {analysis:{
      read:imports.analysis.read,
      publish(ptr, count) {
        const data = new DataView(instance.exports.memory.buffer, ptr, count);
        if (data.getUint32(0, true) === tag) corrupt(data);
        imports.analysis.publish(ptr, count);
      }
    }});
    return instance;
  });
}

test('malformed EXB1 output retires the worker and verification catches byte drift', t => {
  let corrupt;
  interceptBatch(t, 0x31425845, data => corrupt(data));
  const {host, result, fragment, source} = fixture(true);
  for (const [offset, value] of [[0, 0], [4, 16], [8, 3], [12, 1], [16, 2], [20, 41],
    [24, 0], [28, 0], [32, 40], [36, 4097], [36, 1]]) {
    corrupt = data => data.setUint32(offset, value, true);
    const compile = expressionBinder(census, analysis, {...host, batch:true})(result, source);
    assert.throws(() => compile(fragment), /batch/);
    assert.throws(() => compile(fragment), /worker unavailable/);
  }
  corrupt = data => data.setUint8(40, data.getUint8(40) ^ 1);
  const verify = expressionBinder(census, analysis, {...host, batch:true, verify:true})(result, source);
  assert.throws(() => verify(fragment), /disagrees/);
  const gap = fixture(true, {gap:true, tail:2});
  const snapshot = options => expressionBinder(census, analysis, {...gap.host, batch:true, source:true,
    ...options})(gap.result, gap.source);
  assert.throws(() => snapshot({verify:true})(gap.fragment), /disagrees/);
  // Index two would point into the source suffix if it were counted as slots.
  corrupt = data => data.setUint32(28, 2, true);
  assert.throws(() => snapshot({})(gap.fragment), /batch entry/);
});

test('EXB2 must identify real cold and inline entries, preserving every unpaired byte', t => {
  let corrupt;
  interceptBatch(t, 0x32425845, data => corrupt(data));
  const {host, result, fragment, source} = fixture(true, {forward:true});
  const compile = () => expressionBinder(census, analysis,
    {...host, batch:true, source:true, paths:true, verify:true})(result, source);
  for (const [offset, value] of [[0, 0x31425845], [12, 0], [12, 2], [28, 0], [28, 2],
    [28, 0xffffffff], [32, 0], [32, 0xffffffff], [48, 0], [52, 1]]) {
    corrupt = data => data.setUint32(offset, value, true);
    const job = compile();
    assert.throws(() => job(fragment), /expression/);
    assert.throws(() => job(fragment), /worker unavailable/);
  }
  corrupt = data => data.setUint8(data.getUint32(20, true) + data.getUint32(32, true) - 1, 0);
  assert.throws(() => compile()(fragment), /successor/);
  corrupt = data => {
    const cold = data.getUint32(40, true);
    data.setUint8(cold, data.getUint8(cold) ^ 1);
  };
  assert.throws(() => compile()(fragment), /disagrees/);
});

test('a forward guest target alone cannot prove an ungated path', () => {
  const {host, result, fragment, source} = fixture(true, {forward:true});
  // Remove the comparison and br_if after the charge. The original
  // redispatch and both source slots remain valid.
  const code = Array.from(fragment.code);
  code.splice(fragment.relocs[1].offset - 9, 11);
  fragment.code = Uint8Array.from(code);
  fragment.relocs.splice(1, 1);
  fragment.relocs[1].offset -= 11;
  const compile = expressionBinder(census, analysis,
    {...host, batch:true, source:true, paths:true})(result, source);
  assert.throws(() => compile(fragment), /expression edges/);
});
