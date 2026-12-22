// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {test} from 'node:test';
import {pairedEvidence,pairedVariant} from './rust-regions/paired-call-evidence.mjs';

const key = i => String(i).repeat(64);

function example(scene = 'A',change = () => {}) {
  const x = 0x80001000, y = x+512;
  const recipeData = {scene,inputs:key(0),cpus:'0-3',siblings:['0','1','2','3'],
    owners:[
      {entry:x,entries:[x,x+16],lengths:[4,2],digest:key(1)},
      {entry:y,entries:[y],lengths:[scene === 'A' ? 13 : 51],digest:key(2)}
    ],edges:[{caller:0,block:0,target:1}]};
  const recipe = createHash('sha256').update(JSON.stringify(recipeData)).digest('hex');
  const selection = {...recipeData,recipe};
  change(selection);
  const tables = {digest:key(1),fres:0,frsqrte:0};
  // A dropped fragment contributes only to the pre-claim proof.
  const proof = {digest:key(1),members:7,fragments:7,claimed:6,entries:10,bytes:1070,relocations:5};
  const plan = {digest:key(2),moved:3};
  const batch = {digest:key(3),fragments:6,inputBytes:1000,outputBytes:950};
  const audit = {net:210};
  const regions = {entries:10,compiled:6,modules:2,total:6,refused:0,deferred:0,codeBytes:1200,bytes:1290};
  const weighted = {regions,planDigest:key(4),proof,plan,batch};
  const config = {combined:true,weighted,evidence:{...audit,tables},outputTables:{...tables,digest:key(3)}};
  const verify = pairedEvidence({config},recipe,selection);
  function run(id,mutate = () => {}) {
    const trial = {id,scene};
    const {pass,mode,control,probe} = pairedVariant(trial);
    const direct = pass === 'pairDirect', carry = pass === 'pairCarry';
    const changed = direct ? 1 : 2;
    const extra = control ? 0 : direct ? 320 : carry ? 590 : 620;
    const codeBytes = regions.codeBytes+extra+(probe ? 150 : 0);
    const insertion = {callee:key(5),body:key(direct ? 1 : carry ? 2 : 3),
      emission:key(direct ? 4 : carry ? 5 : 6)};
    const call = {grouped:true,placed:true,recipe,inventory:key(6),edges:1,local:1,forwarded:carry ? 2 : 0,
      ...(!control && {insertion})};
    const prepared = {...regions,codeBytes,bytes:codeBytes+90,planDigest:weighted.planDigest,
      call,invalid:0,stale:0,declined:0,regionCompiler:{version:0x72c00025,mask:0x48270000,layout:0x225b3795},
      placement:{applied:true,proof:{...proof,...(probe && {tables})},plan,batch,
        ...(probe && {audit,outputTables:config.outputTables})},
      blockInputs:{captured:5,groups:2,fragments:6,bytes:1000,digest:key(6)},
      ...(!control && {rust:{mode,pass,fragments:6,blocks:changed,inputBytes:950,outputBytes:950+extra,
        changed,refused:6-changed,digest:insertion.body}})};
    const rustPairs = {hot:100,cold:4,interpreted:2,fallback:1,
      inlineHot:direct ? 0 : 80,inlineCold:direct ? 0 : 3,refused:direct ? 0 : 10};
    const row = structuredClone({preparation:{prepared},guest:{regions:{installed:2,mapped:10,bytes:codeBytes}},
      ...(probe && {rustHits:direct ? 107 : 200,rustPairs})});
    mutate(row.preparation.prepared,row);
    return verify(trial,row);
  }
  return run;
}

test('all paired call arms use the same weighted batch and separate probes', () => {
  for (const [id,pass,mode] of [
    ['H','pairDirect','hits'],['P','pairInline','hits'],['U','pairCarry','hits'],
    ['B','pairOriginal','control'],['L','pairDirect','timing'],
    ['D','pairInline','timing'],['R','pairCarry','timing']
  ]) assert.deepEqual(pairedVariant({scene:'A',id}),
    {pass,mode,control:mode === 'control',probe:mode === 'hits',batch:true});
  for (const scene of ['A','B']) {
    const run = example(scene);
    for (const id of 'HPU') assert.equal(run(id).inlineHot,id === 'H' ? 0 : 80);
    for (const id of 'BLDRRDLB') assert.equal(run(id),undefined);
  }
  assert.throws(() => pairedVariant({scene:'C',id:'L'}));
  assert.throws(() => pairedVariant({scene:'B',id:'N'}));
  assert.throws(() => example('A',s => ++s.edges[0].block),/recipe/);
});

test('rejects absent, duplicated or inconsistent probes and site counts', () => {
  const run = example();
  assert.throws(() => run('B'));
  run('H');
  assert.throws(() => run('H'));
  assert.throws(() => run('D'));
  for (const edit of [
    p => ++p.call.forwarded, p => ++p.call.local, p => delete p.placement.audit,
    p => delete p.placement.proof.tables,p => ++p.placement.outputTables.fres,
    p => ++p.rust.blocks,p => p.rust.mode = 'timing',
    (_,r) => ++r.rustHits, (_,r) => r.rustPaired = {}, (_,r) => r.rustPairs.extra = 0,
    (_,r) => Object.assign(r.rustPairs,{hot:0,cold:104}),
    (_,r) => Object.assign(r.rustPairs,{inlineHot:1,hot:99}),
    (_,r) => Object.assign(r.rustPairs,{fallback:-1,hot:102})
  ]) assert.throws(() => example()('H',edit));
  for (const edit of [
    p => p.call.insertion.callee = key(1), p => p.call.insertion.body = key(1),
    p => p.call.insertion.emission = key(4), p => p.call.inventory = key(7),
    p => p.blockInputs.digest = key(7), p => p.placement.plan.moved++,
    (_,r) => Object.assign(r.rustPairs,{inlineHot:0,refused:90})
  ]) assert.throws(() => run('P',edit));
  run('P');
  assert.throws(() => run('U',p => p.call.forwarded = 0));
  assert.throws(() => run('U',p => p.rust.outputBytes = p.rust.inputBytes+324));
  // A successful inline call can eliminate all visits to the public target.
  const counts = run('U',(_,r) => Object.assign(r.rustPairs,{hot:0,inlineHot:180}));
  assert.equal(counts.hot,0);
  assert.equal(counts.inlineHot,180);
});

test('reconciles installed edits with each probe, original proof and clean control', () => {
  const run = example('B');
  for (const id of 'HPU') run(id);
  for (const edit of [
    p => p.call.insertion.callee = key(1), p => p.call.insertion.body = key(2),
    p => p.call.insertion.emission = key(5), p => ++p.call.forwarded,
    p => p.rust.digest = key(0), p => ++p.rust.outputBytes, p => ++p.rust.inputBytes,
    p => ++p.rust.changed, p => ++p.placement.batch.outputBytes, p => p.call.inventory = key(1),
    p => ++p.placement.proof.bytes, p => ++p.entries, p => ++p.bytes, p => p.placement.audit = {},
    p => p.planDigest = key(0), p => p.rust.mode = 'hits', p => ++p.blockInputs.captured,
    (_,r) => ++r.guest.regions.bytes, (_,r) => r.rustHits = 1,
    (p,r) => { p.codeBytes += 60; p.bytes += 60; r.guest.regions.bytes += 60; }
  ]) assert.throws(() => run('D',edit));
  assert.throws(() => run('R',p => ++p.call.forwarded));
  assert.throws(() => run('B',p => p.call.insertion = {}));
  assert.throws(() => run('B',p => p.rust = {}));
  run('L');
  assert.throws(() => run('L',(p,r) => { ++p.codeBytes; ++p.bytes; ++r.guest.regions.bytes; }));
});
