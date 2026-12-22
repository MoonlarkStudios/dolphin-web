// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {scalarCoverage} from './desktop/machine/scalar-coverage.mjs';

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
