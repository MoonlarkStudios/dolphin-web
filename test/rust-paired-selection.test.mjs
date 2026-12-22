// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {test} from 'node:test';
import {localReturns} from './desktop/machine/placement-costs.mjs';
import {pairedSelection,selectPaired} from './desktop/machine/paired-selection.mjs';

const meta = {scene:'B',inputs:'e'.repeat(64),cpus:'0-3',siblings:['0','1','2','3']};
const x = 0x80001000, y = x+512;
const blr = 0x4e800020;
const leaf = [0xe0230000,0xf0240008,blr];
const hex = n => n.toString(16);
const digest = obj => createHash('sha256').update(JSON.stringify(obj)).digest('hex');

function input() {
  function arm(grouped) {
    const setup = [0x38630000,0x3c800001,0x3884ffff];
    const program = [...setup,0x48000001+y-(x+12),...setup,0x48000001+y-(x+28),blr];
    const sites = [110000,210000].map((invoked,i) => ({
      pc:x+16*i,kind:'direct',local:grouped,target:y,lr:x+16*(i+1),invoked,
      outer:1,nested:invoked-1,chained:grouped ? 0 : invoked,refused:0,propagated:0,
      mismatched:1,resumed:invoked-1,redispatched:0,capped:0,budget:0
    }));
    const caller = {name:'r'+hex(x)+'_f'+hex(x),entries:[x,x+16,x+32],lengths:[4,4,1],
      ops:program.map((w,i) => [x+4*i,w]),sites,skipped:0,bytes:500};
    const target = {name:'r'+hex(grouped ? x : y)+'_f'+hex(y),entries:[y],lengths:[leaf.length],
      ops:leaf.map((w,i) => [y+4*i,w]),sites:[],skipped:0,bytes:200};
    const all = [caller,target];
    const bodies = all.map(({name,entries,bytes,ops},id) =>
      ({id,name,entries,entry:entries[0],ms:10-id,wasmBytes:bytes,ops}));
    const modules = grouped ? 1 : 2;
    const rust = {mode:'hits',pass:'transfer',bodies:2,modules,sites:2,calls:2,skipped:0};
    return {bodies,totalMs:100,profile:{version:1,bodies:all},
      prepared:{modules,entries:4,rust},hits:320000};
  }
  return {A:arm(false),B:arm(true),D:arm(true)};
}

function dryRun(words,n,pc) {
  assert.deepEqual(words,Uint32Array.from(leaf));
  assert.equal(n,leaf.length);
  assert.equal(pc,y);
  return true;
}

test('selects one exact label by traffic and keeps source out of the projection', () => {
  const arms = input(), before = structuredClone(arms);
  let rows;
  const result = localReturns(arms,observed => { rows = observed; });
  assert.deepEqual(result,localReturns(arms));
  assert.equal(result.plainReturn.sites,2);
  assert.deepEqual(result.plainReturn.either,{owners:2,sampled:2,percent:19});
  const selected = selectPaired(rows,meta,dryRun);
  const {recipe,...config} = selected;
  assert.equal(recipe,digest(config));
  assert.deepEqual(config,{...meta,edges:[{caller:0,block:1,target:1}],
    owners:arms.D.profile.bodies.map(({entries,lengths,ops}) =>
      ({entry:entries[0],entries,lengths,digest:digest(ops)}))});
  assert.deepEqual(selectPaired(rows.reverse(),meta,dryRun),selected);
  rows[0].caller.ops[0][1] = 0;
  assert.deepEqual(arms,before);
  assert.equal(selected.owners[0].digest,digest(before.D.profile.bodies[0].ops));
});

test('rejects changed labels, incomplete source, unsupported targets and unusable setup', () => {
  const arms = input();
  let rows;
  const inspect = () => localReturns(arms,observed => { rows = observed; });
  inspect();
  assert.throws(() => selectPaired(rows,meta,() => false),/eligible/);
  assert.throws(() => selectPaired(rows,{...meta,inputs:'invalid'},dryRun),/identity/);
  for (const change of [
    r => { r.site.redispatched = 1; },
    r => { r.sampled = false; },
    r => { r.args = 0; },
    r => { r.target.entries.push(y+4); },
    r => { r.site.lr = x; },
    r => { r.caller.ops[(r.site.pc-x)/4][1] = 0; },
    r => { r.caller.ops[(r.site.pc-x)/4+3][1] |= 2; },
    r => { r.caller.lengths[0] = 5; },
    r => { r.caller.entries.push(x+1024); r.caller.lengths.push(1); }
  ]) {
    inspect();
    rows.forEach(change);
    assert.throws(() => selectPaired(rows,meta,dryRun),/eligible/);
  }
  const t = arms.B.profile.bodies[1];
  t.ops = arms.B.bodies[1].ops = null;
  delete t.lengths;
  inspect();
  assert.deepEqual(rows,[]);
  arms.A.profile.bodies[0].sites[0].target += 4;
  assert.throws(inspect);
});

test('rechecks frequencies across arms and uses label order to break ties', () => {
  const arms = input();
  let rows;
  localReturns(arms,observed => { rows = observed; });
  rows[0].site.invoked = rows[1].site.invoked;
  assert.equal(selectPaired(rows.reverse(),meta,dryRun).edges[0].block,0);
  Object.assign(arms.A.profile.bodies[0].sites[1],{resumed:207899,mismatched:2101});
  localReturns(arms,observed => { rows = observed; });
  assert.equal(rows.length,1);
  assert.equal(selectPaired(rows,meta,dryRun).edges[0].block,0);
});

test('a rejected private replay exposes no input path', async () => {
  await assert.rejects(pairedSelection('invalid-private-input','a','A'),
    {message:'Could not verify paired call selection'});
});
