// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {exactRegions, summarizeExact} from './desktop/machine/exact-regions.mjs';
import {returnEdge} from './desktop/machine/return-edge.mjs';
import {compareBodies} from './desktop/machine/weights.mjs';

function owner(entry = 64, ms = 12) {
  const name = 'r00000040_f' + entry.toString(16).padStart(8,'0');
  const ops = [0x80640000, 0x41820008, 0x38630001, 0x4e800020].map((w,i) => [entry+4*i,w]);
  return {name, entry, entries:[entry,entry+8], ops, ms, wasmBytes:90};
}

function native(ops, samples = 1) {
  return {pc:ops[0][0], ops:structuredClone(ops), near:{samples}, far:{samples:0}};
}

function measured(owners, blocks) {
  const prepared = {planDigest:'c'.repeat(64), codeBytes:100,
    regionCompiler:{version:0x72c00025, mask:0x48270000, layout:0x225b3795},
    entries:2*owners.length, total:owners.length, compiled:owners.length, modules:1, deferred:0};
  const source = {host:'browser', scene:'A', inputs:'test', cpus:'8-11', siblings:[[8],[9],[10],[11]],
    result:{browser:'test', guest:{fields:1440, polls:30, fused:true, periods:[{ticks:1000}],
      thread:{all:{cpuMs:100}}}, preparation:{prepared}}};
  const pair = {source, scene:'A', total:50, perTick:0.5, rows:compareBodies(owners, blocks, 2, 0.5)};
  const row = structuredClone(source);
  row.host = 'multi';
  const bodies = owners.map(({name, entries, ops}) => ({
    name, entries:entries.slice(), ops:structuredClone(ops), lengths:[2,2], hits:[7,3],
    activations:8, early:1, misses:1
  }));
  row.result.rustHits = 10*bodies.length;
  row.result.preparation.prepared.codeBytes += 20;
  row.result.preparation.prepared.rust = {mode:'hits', pass:'multi',
    bodies:bodies.length, blocks:2*bodies.length};
  return [pair, {row, profile:{version:1, bodies}}];
}

test('joined and separate matches rank by whole CPU and cost gap independently of block frequency', () => {
  const a = owner(), b = owner(128,10);
  const first = native(a.ops.slice(0,2), 4), second = native(a.ops.slice(2), 3);
  second.far.samples = 1;
  const joined = native(b.ops, 1);
  const [pair, probe] = measured([a,b], [joined,second,first]);
  probe.profile.bodies[0].hits = [1,9];
  const [x,y] = exactRegions(pair,probe);
  assert.equal(x.row, pair.rows[0]);
  assert.equal(x.kind, 'separate');
  assert.deepEqual(x.matches, [first,second]);
  assert.deepEqual(x.hits, [1,9]);
  assert.equal(x.native, 4);
  assert.equal(x.difference, 2);
  assert.equal(y.kind, 'joined');
  assert.deepEqual(y.matches, [joined]);
  assert.deepEqual(y.hits, [7,3]);
  assert.equal(y.difference, 4.5);
  const result = summarizeExact(pair,probe);
  assert.deepEqual(result.byBrowser.map(r => r.rank), [1,2]);
  assert.deepEqual(result.byDifference.map(r => r.rank), [2,1]);
  assert.equal(result.joined.percent, 10);
  assert.equal(result.separate.percent, 12);
  for (const key of [a.name,b.name,String(a.ops[0][1]),'"pc"','"ops"','"hits"','"name"'])
    assert.ok(!JSON.stringify(result).includes(key));
});

function edgeStudy(ambiguous = false, collision = false) {
  const a = owner(), b = owner(128,10);
  a.digest = 'a'.repeat(64);
  b.digest = 'b'.repeat(64);
  a.ops[1][1] = 0x4e800421;
  b.entries[1] += 8;
  b.ops = [0x80640000,0x80a40004,0x7c032840,0x4d820020,0x38630001,0x4e800020]
    .map((w,i) => [b.entry+4*i,w]);
  const owners = [a,b];
  if (collision) {
    const extra = owner(a.entry+16384,1);
    extra.ops[1][1] = 0x4e800421;
    owners.push(extra);
  }
  if (ambiguous) {
    const c = owner(256,1);
    c.entries[1] += 8;
    c.ops = b.ops.map(([pc,w]) => [pc+128,w]);
    owners.push(c);
  }
  const args = measured(owners, [native(a.ops.slice(0,2)),native(a.ops.slice(2)),native(b.ops)]);
  const {bodies} = args[1].profile;
  bodies[0].branch = {watched:b.entry, matched:5, other:1};
  if (collision) bodies[2].branch = {...bodies[0].branch};
  for (const target of bodies.slice(1)) if (!target.branch) target.lengths = [4,2];
  return args;
}

test('dispatch evidence requires two exact owners, a unique target and disjoint bins', () => {
  const args = edgeStudy();
  assert.deepEqual(returnEdge(...args,1,2), {scene:'A',from:1,to:2,differentModules:true,
    callerStarts:7,dispatched:6,matched:5,other:1,percent:500/6,targetStarts:7});
  args[1].profile.bodies[0].branch.matched = 0;
  assert.equal(returnEdge(...args,1,2).percent,0);
  const [caller,target] = args[1].profile.bodies;
  caller.returned = {flat:4,nested:2};
  target.misses = 7;
  assert.deepEqual(returnEdge(...args,1,2).returns,
    {flat:4,nested:2,misses:7,continuationStarts:caller.hits[1]});
  caller.returned.nested = -1;
  assert.throws(() => returnEdge(...args,1,2), /continuation/);
  caller.returned = {flat:4,nested:4};
  assert.throws(() => returnEdge(...args,1,2), /continuation/);
  const contested = edgeStudy(false,true);
  contested[1].profile.bodies[0].returned = {flat:1,nested:0};
  assert.throws(() => returnEdge(...contested,1,2), /continuation/);
  assert.throws(() => returnEdge(...args,2,1));
  assert.throws(() => returnEdge(...edgeStudy(true),1,2), /Ambiguous/);
  for (const change of [
    a => delete a.branch, a => a.branch.watched += 4, a => a.branch.matched = 7,
    a => a.branch.other = -1, a => a.branch.other = 0.5, a => a.branch.matched = 2 ** 53,
    a => { a.branch.matched = 0; a.branch.other = 0; }
  ]) {
    const study = edgeStudy();
    change(study[1].profile.bodies[0]);
    assert.throws(() => returnEdge(...study,1,2));
  }
});

test('joined requires exactly one touching block and complete contiguous guest order', () => {
  const a = owner(), all = native(a.ops);
  for (const corrupt of [
    n => n.pc += 4, n => n.ops[1][1]++, n => n.ops[1][0] += 4,
    n => n.ops.pop(), n => n.ops.push([80,0]), n => n.ops.reverse()
  ]) {
    const changed = structuredClone(all);
    corrupt(changed);
    assert.deepEqual(exactRegions(...measured([a],[changed])), []);
  }
  for (const extra of [native(a.ops), native(a.ops.slice(0,1))])
    assert.deepEqual(exactRegions(...measured([a],[all,extra])), []);
  const gap = owner();
  gap.entries[1] += 8;
  for (const op of gap.ops.slice(2)) op[0] += 8;
  assert.deepEqual(exactRegions(...measured([gap],[native(gap.ops)])), []);
});

test('ambiguous or missing block matches fail and additional inlined code stays out of rankings', () => {
  const a = owner();
  const first = native(a.ops.slice(0,2)), second = native(a.ops.slice(2));
  for (const blocks of [[first], [first,second,structuredClone(second)], [first,native(a.ops.slice(2,3))]])
    assert.deepEqual(exactRegions(...measured([a],blocks)), []);
  const args = measured([a], [first,second,native(a.ops.slice(1),10)]);
  const [record] = exactRegions(...args);
  assert.equal(record.exclusive, false);
  assert.equal(record.native, 1);
  const report = summarizeExact(...args);
  assert.equal(report.separateWithOtherTouches.owners, 1);
  assert.equal(report.separate.owners, 0);
  assert.deepEqual(report.byDifference, []);
});

test('repeated occurrences in overlapping ranges are preserved, never joined by deduplication', () => {
  const a = owner();
  a.ops.splice(2,0,...a.ops.slice(2));
  a.ops[1][1] = 0x38630001;
  const first = native(a.ops.slice(0,4)), second = native(a.ops.slice(4));
  const args = measured([a], [first,second]);
  args[1].profile.bodies[0].lengths = [4,2];
  const [match] = exactRegions(...args);
  assert.equal(match.kind, 'separate');
  assert.deepEqual(match.matches, [first,second]);
  args[0].rows[0].touching.delete(second);
  assert.deepEqual(exactRegions(...args), []);
});

test('inactive and missing probes remain outside scores even with exact static matches', () => {
  const a = owner(), b = owner(128,10);
  const args = measured([a,b], [native(a.ops),native(b.ops)]);
  const {row, profile} = args[1];
  profile.bodies[0].hits = [10,0];
  profile.bodies.pop();
  row.result.rustHits = 10;
  Object.assign(row.result.preparation.prepared.rust, {bodies:1,blocks:2});
  assert.deepEqual(exactRegions(...args), []);
  const report = summarizeExact(...args);
  assert.equal(report.exactWithUnreached.percent, 12);
  assert.equal(report.exactWithoutProbe.percent, 10);
});

test('stale replay, changed analyzer data and unsafe counts invalidate the entire study', () => {
  for (const change of [
    p => p.row.inputs = 'other', p => p.row.result.guest.polls++,
    p => p.row.result.preparation.prepared.planDigest = 'e'.repeat(64),
    p => p.profile.bodies[0].ops[0][1]++, p => p.profile.bodies[0].lengths = [1,3],
    p => p.profile.bodies[0].hits[0] = Number.MAX_SAFE_INTEGER+1, p => p.row.result.rustHits++
  ]) {
    const a = owner();
    const args = measured([a],[native(a.ops)]);
    change(args[1]);
    assert.throws(() => exactRegions(...args));
  }
});
