// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {existsSync} from 'node:fs';
import {groupPlan,throughChain} from './rust-regions/call-groups.js';
import {checkLowering, trials} from './rust-regions/gameplay.mjs';

function fixture() {
  const functions = Array.from({length:6}, (_,i) => {
    const entry = 0x80006000 + i*128;
    return {entry,ranges:[[entry,entry+64]],hash:'1'.repeat(16),sha256:String(i).repeat(64)};
  });
  const owners = [4,1].map((index,i) => {
    const {entry} = functions[index];
    const lengths = i ? [4,2] : [6,4];
    return {entry, entries:[entry,entry+4*lengths[0]],lengths,digest:'a'.repeat(64)};
  });
  return {image:{functions,id:'test'},units:[[0,1],[2],[3,4,5]],
    config:{owners,recipe:'f'.repeat(64)}};
}

test('grouping keeps each original range and moves whole members exactly once', async () => {
  const {config, image, units} = fixture();
  const before = structuredClone(image), a = groupPlan(config,false), b = groupPlan(config,true);
  a.group(image,units);
  assert.deepEqual(units,[[0,1],[2],[3,4,5]]);
  b.group(image,units);
  assert.deepEqual(units,[[0],[2],[3,5],[4,1]]);
  for (const {entry} of config.owners) assert.equal(a.member(entry),b.member(entry));
  assert.deepEqual(image,before);
  assert.deepEqual(await a.report(),{...await b.report(),grouped:false});
  assert.throws(() => b.group(image,units));
});

test('original grouping and additional entry points are accounted for separately', async () => {
  const {config,image} = fixture();
  const a = groupPlan(config,true), b = groupPlan(config,true);
  const units = [[0,2,3],[4],[1],[5]];
  a.group(image,units);
  assert.deepEqual(units,[[0,2,3],[5],[4,1]]);
  const {entry} = image.functions[2];
  image.functions[2].extraEntries = [entry+12];
  b.group(image,[[0,2,3],[4],[1],[5]]);
  assert.notEqual((await a.report()).inventory,(await b.report()).inventory);
});

test('ambiguous, cross-image, stale and truncated plans never create a joint unit', async () => {
  for (const change of [
    ({units}) => units[1].push(0),
    ({units}) => units[0].pop(),
    ({image}) => image.functions[2].entry = image.functions[1].entry,
    ({image}) => image.functions[1].ranges[0][1] = image.functions[4].entry+4,
    ({image}) => image.functions[4].ranges[0][1] = image.functions[4].entry+24,
    ({image}) => image.functions[1].ranges.push([1,2]),
    ({image}) => image.functions[4].sha256 = undefined,
    ({image}) => image.functions[4].hash = ''
  ]) {
    const f = fixture();
    change(f);
    const original = structuredClone(f.units);
    assert.throws(() => groupPlan(f.config,true).group(f.image,f.units));
    assert.deepEqual(f.units,original);
  }
  const f = fixture(), plan = groupPlan(f.config,true);
  plan.group(f.image,[[0,2]]);
  await assert.rejects(plan.report());
});

test('require one exact caller and one two-block leaf with four distinct entries', () => {
  for (const change of [
    c => c.owners.reverse(),
    c => c.owners.pop(),
    c => c.recipe = undefined,
    c => c.owners[0].lengths[0]++,
    c => c.owners[0].lengths[1]++,
    c => c.owners[0].digest = '',
    c => c.owners[1].entries[1]++
  ]) {
    const {config} = fixture();
    change(config);
    assert.throws(() => groupPlan(config,true));
  }
});

test('two separate modules and one group retain identical neighboring keys', async t => {
  const file = new URL('../libretro-build/host-regions/devices/aot-region-module.js',import.meta.url);
  if (!existsSync(file)) return t.skip('requires linked host');
  const {regionModuleKey} = await import(file);
  const options = {compilerVersion:0x72c00025, codegenMask:0x48270000, chain:true};
  const keys = units => Promise.all(units.map(unit => regionModuleKey(unit,options)));
  const {config,image,units} = fixture();
  const separate = structuredClone(units);
  groupPlan(config,false,true).group(image,separate);
  groupPlan(config,true).group(image,units);
  assert.deepEqual(separate,[[0],[2],[3,5],[4],[1]]);
  const members = group => group.map(i => image.functions[i]);
  const one = units.map(members), two = separate.map(members);
  const joint = await keys(one), solo = await keys(two);
  assert.deepEqual(joint.slice(0,3),solo.slice(0,3));
  assert.equal(new Set([joint[3],solo[3],solo[4]]).size,3);
  for (const i of [0,1]) for (const change of [
    f => f.extraEntries = [f.entry+4], f => f.sha256 = '9'.repeat(64)
  ]) {
    const prior = one.at(-1)[i], changed = structuredClone(prior);
    change(changed);
    assert.notEqual((await keys([one.at(-1).with(i,changed)]))[0],joint[3]);
    const next = await keys(two.with(3+i,[changed]));
    assert.notEqual(next[3+i],solo[3+i]);
    assert.deepEqual(next.with(3+i,solo[3+i]),solo);
  }
});

test('forcing the ordinary chain exit never edits an owner or changes its entry map', () => {
  const original = [256,512].map(entry => ({entry, entries:[entry,entry+4],
    code:Uint8Array.of(32,0,18,128,128,128,128,0,11), relocs:[{kind:'dispatch',offset:3}]}));
  const before = structuredClone(original);
  const next = throughChain(original);
  assert.deepEqual(original,before);
  for (const [i,f] of next.entries()) {
    assert.deepEqual(f.relocs,[{kind:'jump',targetPc:0,offset:3}]);
    assert.equal(f.entries,original[i].entries);
    assert.equal(f.code,original[i].code);
  }
  for (const change of [p => p.pop(), p => p[0].entries.push(0), p => p[1].code[2] = 16,
    p => p[1].relocs.pop(), p => p[0].relocs.push(p[0].relocs[0])]) {
    const copy = structuredClone(original);
    change(copy);
    assert.throws(() => throughChain(copy));
  }
});

test('only the experimental runner accepts exactly one four-block replacement', () => {
  for (const pass of ['callMaterialized','callLive','callReuse']) {
    const stats = {pass,mode:'timing',changed:1,refused:1,fragments:2,blocks:4,inputBytes:400,
      outputBytes:720,privateBytes:230,replacedBytes:230,publicBytes:320,digest:'d'.repeat(64)};
    checkLowering('rust',stats,pass);
    for (const patch of [{replacedBytes:231},{privateBytes:229},{blocks:2},{outputBytes:719},
      {changed:2,refused:0,blocks:8},{outputBytes:4497,publicBytes:4097}])
      assert.throws(() => checkLowering('rust',{...stats,...patch},pass));
    assert.throws(() => trials('8-11',pass));
  }
});
