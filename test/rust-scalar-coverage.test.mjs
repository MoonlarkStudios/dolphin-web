// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {runExposure,scalarCoverage,scalarRunCoverage} from './desktop/machine/scalar-coverage.mjs';
import {completeScalarSource,runSummary} from './rust-regions/scalar-replay.mjs';

const load = 0xc0010000, add = 0xec00002a; // lfs f0,0(r1) and fadds f0,f0,f0
const fcmpu = 0xfc000000, fcmpo = 0xfc000040, bc = 0x41820008, blr = 0x4e800020;
const prefix = [load,add,add];

function row(words,fields = {}) {
  return {words,id:7,ordinal:0,visits:3,matched:true,percent:6.25,...fields};
}

// Both synthetic instructions write f0. Every write except the last is
// overwritten, including a load that replaces an arithmetic result.
function classify(words) {
  assert.ok(Array.isArray(words));
  const scalar = word => word === load || word === add;
  const start = words.findIndex(scalar);
  if (start < 0) return [];
  let end = start, loads = 0;
  while (scalar(words[end])) {
    if (words[end] === load) ++loads;
    ++end;
  }
  const length = end-start, math = length-loads;
  const inputs = Number(words[start] === add);
  return math ? [{start,length,math,loads,stores:0,bases:Number(loads > 0),inputs,outputs:1,
    forwarded:math-inputs,products:0,localFactors:0,loadedFactors:0,localPairs:0,fused:0,localFused:0,flagWrites:0,
    loadAfterStore:false,overwritten:length-1,overwrittenMath:math-Number(words[end-1] === add)}] : [];
}

function emit(words) {
  assert.ok(words instanceof Uint32Array);
  assert.ok(words.length >= 3 && words.length <= 64);
  assert.equal(words[0],load);
  assert.equal(words.at(-1),add);
  return words.filter(w => w === add).length >= 2;
}

test('scalar coverage charges each owner once and weights only instruction counts by visits',() => {
  const rows = [
    row([...prefix,fcmpu,bc]),
    row([...prefix,add,fcmpo,bc],{ordinal:1,visits:5}),
    row([load,add,load,add,fcmpu],{id:9,visits:4,percent:1.25}),
    row([...prefix,fcmpu,bc],{id:10,visits:0,matched:false}),
    row([...prefix,fcmpo,bc],{id:11,visits:0})
  ];
  const {report,candidates} = scalarCoverage(rows,classify,emit);
  assert.equal(report.missing,1);
  assert.equal(report.cold,1);
  assert.deepEqual(report.strict,{owners:1,blocks:2,percent:6.25,starts:8,math:21,overwritten:21});
  assert.deepEqual(report.flexible,{owners:2,blocks:3,percent:7.5,starts:12,math:29,overwritten:33});
  assert.equal(candidates.length,2);
  for (const r of rows.slice(0,2)) {
    const candidate = candidates.find(c => c.row.ordinal === r.ordinal);
    assert.deepEqual(candidate.row,r);
    assert.deepEqual(candidate.span,classify(r.words)[0]);
  }
});

test('strict admission requires exactly one FP comparison and a conditional branch after the prefix',() => {
  for (const suffix of [[],[fcmpu],[bc],[fcmpo,blr],[blr,bc],[fcmpu,bc,blr],[load,fcmpo,bc],
    [fcmpu+0x200000,bc],[fcmpo+0x400000,bc],[fcmpu+1,bc]]) {
    const {report,candidates} = scalarCoverage([row([...prefix,...suffix])],classify,emit);
    assert.equal(report.flexible.blocks,1);
    assert.equal(report.strict.blocks,0);
    assert.deepEqual(candidates,[]);
  }
});

test('a rejected longer emission retries at the last arithmetic boundary and reclassifies the prefix',() => {
  const attempts = [];
  const words = [...prefix,load,add,load,fcmpu,bc];
  const {report,candidates} = scalarCoverage([row(words)],classify,shorter => {
    attempts.push(Array.from(shorter));
    return emit(shorter) && shorter.length === 3;
  });
  assert.deepEqual(attempts,[[...prefix,load,add],prefix]);
  assert.deepEqual(report.flexible,{owners:1,blocks:1,percent:6.25,starts:3,math:6,overwritten:6});
  assert.equal(report.strict.blocks,0);
  assert.deepEqual(candidates,[]);
});

test('the longest accepted entry prefix stops at 64 words and excludes failed or interior spans',() => {
  const words = [load,...Array(64).fill(add),fcmpu,bc];
  const {report,candidates} = scalarCoverage([row(words)],classify,emit);
  assert.equal(report.flexible.math,63*3);
  assert.equal(report.strict.blocks,0);
  assert.deepEqual(candidates,[]);
  for (const excluded of [[0x60000000,...prefix,fcmpu,bc],[load,add,fcmpu,bc]]) {
    assert.equal(scalarCoverage([row(excluded)],classify,emit).report.flexible.blocks,0);
  }
  const refused = scalarCoverage([row([...prefix,fcmpu,bc])],classify,() => false);
  assert.equal(refused.report.flexible.blocks,0);
  assert.deepEqual(refused.candidates,[]);
});

test('ambiguous block identity, inconsistent CPU weights and invalid visits fail closed',() => {
  const words = [...prefix,fcmpu,bc];
  for (const extra of [
    row(words),row(words,{ordinal:1,percent:7}),row(words,{id:8,matched:false}),
    row(words,{id:8,visits:0.5}),row(words,{id:8,visits:Number.MAX_SAFE_INTEGER})
  ]) assert.throws(() => scalarCoverage([row(words),extra],classify,emit));
});

const store = 0xd0010000, fused = 0xec00003a;

// Preserve positions when the classifier sees an unsupported operation.
// As with the original prefix test, all floating-point operands are f0.
function runs(words) {
  const result = [];
  for (let i=0;i<words.length;) {
    const start = i;
    while ([load,add,fused].includes(words[i])) ++i;
    if (start === i) {
      ++i;
      continue;
    }
    const sequence = words.slice(start,i);
    const [span] = classify(sequence.map(w => w === fused ? add : w));
    if (span) result.push({...span,start,fused:sequence.filter(w => w === fused).length});
  }
  return result;
}

test('scalar runs split at each store and reuse identical arithmetic intervals across screens',() => {
  const words = [add,fused,store,load,add,add,store,add,store,add,blr];
  const attempts = [];
  const {report,candidates,refused} = scalarRunCoverage([row(words)],runs,input => {
    assert.ok(input instanceof Uint32Array);
    attempts.push(Array.from(input));
    return true;
  });
  assert.deepEqual(attempts,[[add,fused],prefix,[add,add]]);
  assert.deepEqual(report,{missing:0,cold:0,reached:1});
  assert.deepEqual(candidates.map(({span,modes}) => [span.start,modes]),[
    [0,['runs','arithmetic']],[3,['runs']],[4,['arithmetic']]]);
  assert.deepEqual(refused,[]);
  assert.deepEqual(runExposure(candidates.slice(0,2)),{owners:1,spans:2,blocks:1,starts:3,percent:6.25,
    loads:3,math:12,fused:3,forwarded:9,overwrittenMath:6});
  assert.deepEqual(words,[add,fused,store,load,add,add,store,add,store,add,blr]);
});

test('scalar runs distinguish unsupported plans, oversized runs and unavailable history',() => {
  const words = [...Array(65).fill(add),store,add,add,blr];
  const samples = [row(words),row(words,{ordinal:1,matched:false,visits:0}),row(words,{ordinal:2,visits:0})];
  const {report,candidates,refused} = scalarRunCoverage(samples,runs,input => {
    assert.equal(input.length,2);
    return null;
  });
  assert.deepEqual(report,{missing:1,cold:1,reached:1});
  assert.deepEqual(candidates,[]);
  assert.deepEqual(refused.map(({span}) => span.length),[65,2]);
  assert.equal(runExposure(refused).starts,3);
  assert.equal(runExposure(refused).math,201);
});

test('scalar runs reject overlapping spans, crossed stores and inexact projected totals',() => {
  const words = [add,add,store,add,add];
  const [span] = runs(words);
  for (const spans of [[span,span],[{...span,start:1}],[{...span,start:4}]])
    assert.throws(() => scalarRunCoverage([row(words)],() => spans,() => true),/boundaries/);
  assert.throws(() => runExposure([{row:row(words,{visits:Number.MAX_SAFE_INTEGER}),span}]),/totals/);
});

test('replay skips holes and entries before the snapshot but permits repeated source occurrences',() => {
  const entry = 0x80000000;
  const complete = offsets => completeScalarSource({entry,ops:offsets.map(i => [entry+4*i,add])});
  assert.ok(complete([0,1,2,1]));
  assert.ok(complete([0,2,1]));
  for (const offsets of [[],[0,2],[-1,0],[1,2]]) assert.equal(complete(offsets),false);
});

test('rank each screen by projected overwritten results and partition source exclusions',() => {
  const rows = [
    row([load,add,add,blr],{id:1,visits:11}),
    row([fused,add,add,blr],{id:2,visits:6}),
    row([load,fused,add,blr],{id:3,visits:100})
  ];
  const {candidates} = scalarRunCoverage(rows,runs,() => true);
  const groups = {candidates,emitterRefused:[],overLimit:[],unretained:[],incomplete:[],
    capture:[],original:[],batch:[],assembled:[]};
  for (const item of candidates) {
    if (item.row.id === 3) groups.incomplete.push(item);
    else groups.assembled.push({...item,metrics:{moduleGrowth:item.span.length*10}});
  }
  const both = runSummary(groups,'runs'), arithmetic = runSummary(groups,'arithmetic');
  assert.equal(both.candidates.spans,3);
  assert.equal(both.incomplete.spans,1);
  assert.equal(both.assembled.math,40);
  assert.equal(both.assembled.overwrittenMath,23);
  assert.equal(both.assembled.loads,11);
  assert.equal(arithmetic.assembled.loads,0);
  assert.equal(arithmetic.interior.starts,11);
  assert.equal(arithmetic.withFused.fused,6);
  assert.equal(both.leading.visits,6);
  assert.deepEqual(both.leading,both.leadingFused);
  assert.deepEqual(both.moduleGrowth,[30,30]);
  assert.deepEqual(arithmetic.moduleGrowth,[20,30]);
  groups.incomplete = [];
  assert.throws(() => runSummary(groups,'runs'),/accounting/);
});
