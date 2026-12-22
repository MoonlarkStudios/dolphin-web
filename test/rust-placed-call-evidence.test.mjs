// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {existsSync} from 'node:fs';
import {test} from 'node:test';
import {placedEvidence,variant} from './rust-regions/placed-call-evidence.mjs';
import {registerSource} from './rust-regions/placed-call-study.mjs';
import {rustRoutes} from './rust-regions/routes.mjs';

const source = (process.env.DOLPHIN_SOURCE || 'vendor/wasm-dolphin')+'/src/';
test('placed callers run after grouping and ownership, before one final assembly', {
  skip:!existsSync(source+'aot-optimizer.js')
},() => {
  const optimizer = '/player/devices/aot-optimizer.js', translator = '/player/devices/aot-orchestrator.js';
  for (const scene of 'DE') for (const id of 'HPBLDR') {
    const {batch,mode,pass} = variant({scene,id});
    const routes = new Map([[optimizer,source+'aot-optimizer.js'],[translator,source+'aot-orchestrator.js']]);
    const route = rustRoutes(routes,'placementCall',{batch,mode,pass});
    const code = route(optimizer);
    const order = ['globalThis.placementStudy.group(m,groups);','blocks.group(m, groups);',
      'globalThis.placementStudy.capture(unit,result,fragments);','await this.assemble(blocks.rewrite('];
    for (const s of order) assert.equal(code.split(s).length,2);
    assert.ok(code.indexOf(order[0]) < code.indexOf(order[1]));
    assert.ok(code.indexOf(order[2]) < code.indexOf(order[3]));
    assert.equal(code.includes('globalThis.placementStudy.lower(fragments)'),batch);
    assert.equal(code.includes('placed:true, placedSnapshot'),true);
    assert.equal(routes.has('/player/marker.js'),!['control','timing'].includes(mode));
    assert.ok(route(translator).includes('globalThis.rustBlocks.capture(m, f, result);'));
    assert.ok(route(translator).includes('globalThis.placementStudy.continuation(f.entry,next.fragment);'));
  }
  for (const pass of [null,{pass:'parentTriple',mode:'timing',batch:true},
    {pass:'leafOriginal',mode:'control',batch:false},{pass:'parentInline',mode:'machine',batch:false}])
    assert.throws(() => rustRoutes(new Map(),'placementCall',pass),/Invalid placed call/);
});

const channels = {registerSave:'rustSave',registerRestore:'rustRestore'};

function example(scene,droppedBytes = 0,design = 'placedCalls') {
  const register = channels[design];
  const parent = scene === 'E', edges = parent || register ? 1 : 2;
  const key = n => String(n).repeat(64);
  const tables = {digest:key(1),fres:0,frsqrte:0};
  const fragments = droppedBytes ? 7 : 6;
  const proof = {digest:key(1),members:fragments,claimed:6,fragments,entries:10,
    bytes:900+droppedBytes,relocations:5};
  const plan = {digest:key(2),moved:3};
  const batch = {digest:key(3),fragments:6,inputBytes:900,outputBytes:850};
  const outputTables = {...tables,digest:key(3)};
  const audit = {net:391};
  function expected(lowered) {
    const codeBytes = lowered ? 1100 : 1150;
    const regions = {entries:10,compiled:6,modules:2,total:6,refused:0,deferred:0,codeBytes,bytes:codeBytes+90};
    return {regions,planDigest:key(4),plan,proof,...(lowered && {batch})};
  }
  const config = {weighted:expected(true),outputTables,evidence:{...audit,tables}};
  const verify = placedEvidence({grouped:expected(false),config},key(5),
    register ? undefined : {owners:parent ? 3 : 2,edges,originalLocal:0},design);
  function replay(id,mutate = () => {}) {
    const trial = {scene,id};
    const {batch:lowered,probe,control,mode,pass} = variant(trial,design);
    const {regions,planDigest} = expected(lowered);
    const extra = parent ? 800 : 66*edges;
    const codeBytes = regions.codeBytes+(control ? 0 : extra)+(probe ? 200 : 0);
    const call = {grouped:true,placed:true,recipe:key(5),inventory:key(6),edges,local:edges,
      ...(parent && {triple:true}),...(!control && {insertion:{emission:key(7),body:key(lowered ? 8 : 9)}})};
    const inputBytes = lowered ? batch.outputBytes : batch.inputBytes;
    const p = {...regions,codeBytes,bytes:codeBytes+90,planDigest,call,invalid:0,stale:0,declined:0,
      regionCompiler:{version:0x72c00025,mask:0x48270000,layout:0x225b3795},
      placement:{applied:true,proof:{...proof,...(probe && {tables})},plan,...(lowered && {batch}),
        ...(probe && {audit,...(lowered && {outputTables})})},
      blockInputs:{captured:5,groups:2,fragments:6,bytes:900,digest:key(6)},
      ...(!control && {rust:{mode,pass,fragments:6,blocks:edges,inputBytes,outputBytes:inputBytes+extra,
        changed:1,refused:5,digest:key(lowered ? 1 : 2)}})};
    if (register) {
      if (!control) p.insertion = {...call.insertion,source:key(5)};
      delete p.call;
    }
    const marked = register ? {rustHits:102,[register]:{hot:100,fallback:2}} :
      parent ? {rustHits:110,rustCall:{hot:100,second:3,continuation:100,fallback:10},
      rustParentExits:{direct:99,mismatch:0,budget:1}} :
      {rustHits:100,rustLeaf:{hot:100,flat:95,exhausted:1,nested:4}};
    const row = structuredClone({preparation:{prepared:p},guest:{regions:{installed:2,mapped:10,bytes:codeBytes}},
      ...(probe && marked)});
    mutate(row.preparation.prepared,row);
    return verify(trial,row);
  }
  return replay;
}

for (const [design,channel] of Object.entries(channels))
test(design+' requires a sampled source, two counters and identical emissions',() => {
  const run = example('D',70,design);
  const other = channel === 'rustSave' ? 'rustRestore' : 'rustSave';
  for (const id of 'HPBLDR') assert.equal(variant({scene:'D',id},design).pass,design);
  for (const id of 'HP') assert.deepEqual(run(id),{hot:100,fallback:2});
  for (const id of 'BLDRRDLB') run(id);
  for (const edit of [
    p => delete p.insertion.source, p => p.insertion.source = 'e'.repeat(64),
    p => ++p.rust.changed, p => p.call = {}, (_,row) => ++row.rustHits,
    (_,row) => row[channel].hot = 0, (_,row) => row[channel].fallback = -1,
    (_,row) => row[channel].extra = 0, (_,row) => row[other] = row[channel],
    (_,row) => delete row[channel], p => p.rust.outputBytes = p.rust.inputBytes+32769
  ]) assert.throws(() => example('D',70,design)('H',edit));
  const mismatch = example('D',70,design);
  mismatch('H');
  assert.throws(() => mismatch('P',p => p.insertion.emission = 'e'.repeat(64)),/direct emission/);
  assert.throws(() => run('R',p => p.insertion.body = 'e'.repeat(64)));
  assert.throws(() => run('R',p => p.rust.digest = '2'.repeat(64)),/marked body/);
  assert.throws(() => run('L',(_,row) => row[channel] = {hot:100,fallback:2}));
  // Only 25 bytes left for two markers, even with matching installed sizes.
  assert.throws(() => run('L',(p,row) => {
    p.bytes += 175;
    p.codeBytes += 175;
    row.guest.regions.bytes += 175;
  }),/Missing installed block probes/);
  assert.throws(() => run('D',p => p.insertion = {}));
  assert.throws(() => variant({scene:'E',id:'P'},design));
});

test('restore receipt binds each block start, length and ordered overlapping words',() => {
  const lengths = [3,22,5,5,5,5,5,5,4,21,1];
  const entries = lengths.map((_,i) => 0x1000+256*i);
  entries[9] = entries[1]+4;
  const ops = lengths.flatMap((length,i) => Array.from({length},(_,j) =>
    [entries[i]+4*j,0x80600000+4*(i === 9 ? j+1 : j)]));
  ops[3][1] = 0xb9a30000; // lmw r13,0(r3)
  ops.at(-1)[1] = 0x4c000064; // rfi
  const owner = {name:'sample',entries,lengths,ops};
  const sample = b => ({...b,entry:b.entries[0],ms:1});
  const source = (owners,samples) => registerSource('registerRestore',owners,samples);
  const bytes = Buffer.alloc(4*(1+2*entries.length+ops.length));
  let offset = bytes.writeUInt32LE(entries[0]), op = 0;
  for (const [i,n] of lengths.entries()) {
    offset = bytes.writeUInt32LE(entries[i],offset);
    offset = bytes.writeUInt32LE(n,offset);
    for (let j = 0; j < n; ++j) offset = bytes.writeUInt32LE(ops[op++][1],offset);
  }
  const expected = createHash('sha256').update(bytes).digest('hex');
  assert.equal(source([owner],[sample(owner)]),expected);
  const legacy = sample(owner);
  delete legacy.lengths;
  assert.equal(source([owner],[legacy]),expected);
  // Move an interior block in both captures, preserving the root and all
  // words. The old flat receipt could not distinguish this translation.
  const moved = structuredClone(owner);
  moved.entries[2] += 4;
  for (const operation of moved.ops.slice(25,30)) operation[0] += 4;
  assert.notEqual(source([moved],[sample(moved)]),expected);
  for (const edit of [
    b => ++b.lengths[2], b => b.lengths.pop(), b => b.blockCount = 10
  ]) {
    const stale = sample(structuredClone(owner));
    edit(stale);
    assert.throws(() => source([owner],[stale]),/sampled blocks/);
  }
  assert.throws(() => source([owner,owner],[sample(owner)]),/profiled owner/);
  for (const edit of [
    b => b.ms = 0, b => ++b.entry, b => ++b.ops[1][1], b => ++b.entries[1]
  ]) {
    const stale = sample(structuredClone(owner));
    edit(stale);
    assert.throws(() => source([owner],[stale]),/sampled owner/);
  }
  for (const edit of [
    b => b.ops[3][1] = 0, b => b.ops.at(-1)[1] = 0, b => ++b.ops[4][1],
    b => ++b.ops[4][0], b => --b.lengths[1], b => --b.lengths[9]
  ]) {
    const changed = structuredClone(owner);
    edit(changed);
    assert.throws(() => source([changed],[sample(changed)]));
  }
});

for (const scene of 'DE') {
  test('a fully dropped fragment only contributes to the translation proof in '+scene,() => {
    const run = example(scene,70);
    for (const id of 'HPBLDR') run(id);
    assert.throws(() => example(scene,70)('H',p => p.blockInputs.bytes += 70),/block totals/);
    assert.throws(() => example(scene,70)('H',p => p.placement.proof.bytes -= 70),/byte totals/);
  });

  test('match both pre-insertion controls, emissions and probes in '+scene,() => {
    const run = example(scene);
    assert.throws(() => run('L'));
    for (const id of 'HP') assert.equal(run(id).hot,100);
    for (const id of 'BLDRRDLB') assert.equal(run(id),undefined);
    for (const edit of [
      p => delete p.call.placed, p => ++p.call.local, p => p.call.insertion.body = '0'.repeat(64),
      p => p.call.insertion.emission = 'e'.repeat(64), p => p.rust.digest = '0'.repeat(64),
      p => p.rust.mode = 'hits',p => ++p.rust.inputBytes,p => p.planDigest = '1'.repeat(64),
      p => ++p.placement.batch.outputBytes,p => ++p.placement.proof.bytes,p => ++p.bytes,
      p => ++p.blockInputs.bytes,p => ++p.modules,(_,row) => ++row.guest.regions.bytes,
      (_,row) => row.rustHits = 1
    ]) assert.throws(() => run('R',edit));
    for (const edit of [
      p => delete p.placement.outputTables,p => p.placement.audit.net++,
      p => delete p.placement.proof.tables,p => p.call.insertion.emission = 'e'.repeat(64),
      (_,row) => scene === 'D' ? row.rustLeaf.nested += 3 : row.rustParentExits.direct -= 3
    ]) {
      const probe = example(scene);
      probe('H');
      assert.throws(() => probe('P',edit));
    }
  });
}
