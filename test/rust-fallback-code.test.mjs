// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import test from 'node:test';
import {matchFallback} from './desktop/machine/fallback-code.mjs';
import {allocation} from './desktop/machine/fallback-counts.mjs';
import {laneCounts} from './desktop/machine/scalar-code.mjs';

const listing = [
  'B0: AO#0 (no frame) instructions: [0, 3)',
  '0: gap ([stack:5|w32] = [rax|R|w32]; [fp_stack:7|s128] = [xmm2|R|s128]) ()',
  '[rbx|R|w32] = X64Movl : MR1I A B #20',
  '1: gap ([rbx|R|w32] = [stack:5|w32]) ([stack:8|w32] = [stack:5|w32])',
  'X64Movdqu : MR1I A B #160 C',
  '2: gap ([stack:5|w32]; [rbx|R|w32]) ()',
  'X64Cmp32 && branch if equal [stack:5|w32] #-4 X Y',
  'successors: B1 B2',
  'B1: AO#1 (deferred) instructions: [3, 5)',
  '3: gap () ()',
  'ArchCallWasmFunctionIndirect',
  '4: gap () ()',
  'X64Cmp32 && branch if not equal [rcx|R|w32] #-4 Z W',
  'successors: B2 B0',
  'B2: AO#2 instructions: [5, 7)',
  '5: gap () ()',
  'ArchPrepareTailCall',
  '6: gap () ()',
  'ArchTailCallWasm',
  'successors:'
].join('\n');

test('scheduled moves, independent stack operands and dispatcher comparisons stay separate', () => {
  const {counts:c} = allocation(listing, new Set([0xfffffffc, 8]));
  assert.deepEqual(c.stackMoves, {spills:2, reloads:1, stackCopies:1, otherStackWrites:0,
    instructionInputs:1, instructionOutputs:0});
  assert.deepEqual(c.frame, {bytes:null, referencedSlots:3, highestSlot:8});
  assert.deepEqual(c.dispatcher, {entries:2, comparisons:2, distinct:1, repeated:1});
  assert.deepEqual(c.calls, {direct:0, indirect:1, directTail:1, indirectTail:0});
  assert.equal(c.control.edges, 4);
  assert.equal(c.control.decisionExcess, 2);
  assert.equal(c.control.conditional, 2);
  assert.equal(c.control.instructions, 7);
  assert.equal(c.stateLike.gprReads, 1);
  assert.equal(c.stateLike.fprWrites, 1);
  assert.equal(allocation(listing, new Set([4])).counts.dispatcher.distinct, 0);
  assert(!JSON.stringify(c).includes('4294967292'));
});

test('reject incomplete CFG or unsupported allocation format', () => {
  for (const bad of [listing.replace('B1 B2','B1 B3'), listing.replace('successors: B1 B2',''),
    listing.replace('6: gap () ()','6: gap ()'), listing.replace('6: gap','7: gap')])
    assert.throws(() => allocation(bad, new Set()));
});

test('scalar stores must match at each lane even when totals are unchanged', () => {
  const store = at => [32,0,32,40,57,3,at,1];
  const data = [68,...store(160),26];
  const code = Uint8Array.from([0,...data,...store(160),...store(168),11]);
  const text = listing
    .replace('X64Movdqu','X64Movsd')
    .replace('ArchPrepareTailCall','X64Movsd : MR1I A B #168 D')
    .replace('X64Movl : MR1I A B #20','X64Movsd : MR1I A B #160');
  const measure = (output,words = [0xec000032]) =>
    laneCounts(code,[],new Map(),new Set(),output,words).stores;
  assert.deepEqual(measure(text),{wasm:2,allocated:2,missing:0,extra:0,target:2,targetSameCount:2});
  assert.deepEqual(measure(text.replace('#168','#160')),
    {wasm:2,allocated:2,missing:1,extra:1,target:2,targetSameCount:0});
  assert.equal(measure(text.replace('#168','#672')).allocated,1);
  assert.throws(() => measure(text,[0xec200032]));
});

// Synthetic operation counts satisfy the broad structural screen. Actual
// acceptance additionally requires a retained module and a native match.
function mock(host, pass, wasmBytes, privateBytes) {
  const ops = [];
  for (const [op, count, xo = 0] of [[56,13],[60,6],[4,9,15],[4,6,12],[4,6,14],
    [50,3],[54,3],[14,2],[37,1],[15,1],[19,1]])
    for (let i = 0; i < count; ++i) ops.push([ops.length * 4, (op << 26 | xo << 1) >>> 0]);
  const body = {digest:'a'.repeat(64), name:'owner', index:3, entry:0, entries:[0], ops, wasmBytes,
    ...(pass && {direct:true}), ...(privateBytes && {privateIndex:7, privateOwner:0, privateBytes})};
  const prepared = {planDigest:'b'.repeat(64), modules:1, ...(pass && {rust:{pass, large:1}})};
  return {scene:'A', browser:'one', builds:['native',host], rows:[{body, exact:[{}]}],
    source:{host, inputs:'same', cpus:'same', siblings:[], result:{guest:{periods:[]},
      preparation:{prepared}}}};
}

test('match four fresh hosts with optional historic layout and catch independent mismatches', () => {
  const pairs = [mock('browser', undefined, 120), mock('bridge','pairedBridge',120,10),
    mock('merged','pairedMerged',230), mock('split','pairedSplit',80,150),
    mock('direct','pairedBody',220)];
  assert.equal(matchFallback(pairs).length, 5);
  assert.equal(matchFallback(pairs.slice(0,4)).length, 4);
  assert.throws(() => matchFallback(pairs.slice(1)));
  assert.throws(() => matchFallback([...pairs, pairs[1]]));
  for (const mutate of [
    p => p[1].rows[0].body.privateBytes++,
    p => p[1].rows[0].body.wasmBytes++,
    p => p[2].rows[0].body.ops[0][1]++,
    p => p[2].source.result.preparation.prepared.rust.pass = 'pairedSplit',
    p => p[3].rows[0].body.privateIndex = 3,
    p => p[3].rows[0].exact.push({}),
    p => p[3].source.inputs = 'other',
    p => p[3].browser = 'other',
    p => p[3].source.result.preparation.prepared.modules++
  ]) {
    const bad = structuredClone(pairs);
    mutate(bad);
    assert.throws(() => matchFallback(bad));
  }
});
