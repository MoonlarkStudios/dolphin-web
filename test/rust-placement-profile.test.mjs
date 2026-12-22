// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {extractPlacement,placementProfile} from './desktop/machine/placement-profile.mjs';

const a = 0x80001000, b = a+128, c = b+128, absent = c+128;
const hex = n => n.toString(16).padStart(8,'0');

function direct(target,invoked,local = false,refused = 0) {
  return {kind:'direct',local,target,invoked,lr:a+4,budget:2,capped:1,outer:invoked,nested:0,
    chained:local ? 0 : invoked-refused,refused,propagated:0,mismatched:0,resumed:invoked,redispatched:0};
}

function indirect(target1,first,target2 = null,second = 0,other = 0) {
  return {kind:'indirect',budget:1,target1,first,target2,second,other};
}

// Include an owner without ANA1 or CPU samples. Its public entries and
// counted transfers still matter if moving a sibling would split calls.
function owner(group,entry,records) {
  const entries = records.map((_,i) => entry+4*i);
  return {name:'r'+hex(group)+'_f'+hex(entry),entries,ops:null,bytes:512,skipped:0,
    sites:records.map((s,i) => ({...s,pc:entries[i]}))};
}

function fixture(records, weights = [0.0006,2.0246]) {
  const roster = [owner(a,a,records),owner(b,b,[direct(c,17,true),direct(a,11)]),
    owner(b,c,[direct(b+4,12,true)])];
  const bodies = [1,0].map(id => {
    const {entries,name,bytes} = roster[id], ms = weights[id];
    return {name,id,index:4,entry:entries[0],entries:entries.slice(),ops:null,ms,periodMs:[ms],wasmBytes:bytes};
  });
  const sites = roster.flatMap(r => r.sites), calls = sites.filter(s => s.kind === 'direct').length;
  const rustHits = sites.reduce((n,s) => n+(s.invoked ?? s.first+s.second+s.other),0);
  const cpuProfile = {fragments:{functions:bodies.length},estimatedMs:{fragment:weights[0]+weights[1]}};
  const guest = {periods:[{ticks:1}],thread:{all:{cpuMs:weights[1]+10,cpuProfile},periods:[{all:{cpuProfile}}]}};
  const plan = {planDigest:'a'.repeat(64),compiled:2,total:2,deferred:0,modules:2,entries:records.length+3,
    codeBytes:2000,regionCompiler:{version:0x72c00025,mask:0x48270000,layout:0x225b3795}};
  const row = {host:'browser',scene:'D',build:'b'.repeat(64),inputs:'c'.repeat(64),
    cpus:'1-4',siblings:['1','2','3','4'],result:{browser:'test',preparation:{prepared:plan}}};
  const control = {row,guest,profile:{version:1,bodies,unmappedFragments:0,unmappedMs:0}};
  const probe = {row:structuredClone(row),guest:structuredClone(guest),profile:{version:1,bodies:roster}};
  probe.row.host = 'transfer';
  probe.row.build = 'd'.repeat(64);
  probe.row.result.rustHits = rustHits;
  Object.assign(probe.row.result.preparation.prepared,{codeBytes:3000,
    rust:{mode:'hits',pass:'transfer',modules:2,bodies:3,sites:sites.length,calls,skipped:0}});
  return {control,probe,run:() => extractPlacement(control,probe)};
}

test('whole-owner weights join by roster ID and retain directional local and external calls', () => {
  const records = [direct(b+4,9,false,3),direct(a+4,15,true),direct(b,14),direct(absent,9,false,9),
    direct(c,7,false,7),indirect(b,100000)];
  const {control,probe,run} = fixture(records);
  const result = run();
  assert.deepEqual(result,{
    scene:'D',inputs:control.row.inputs,cpus:'1-4',siblings:control.row.siblings,browser:'test',
    planDigest:control.row.result.preparation.prepared.planDigest,builds:[control.row.build,probe.row.build],
    owners:[{entry:a,entries:records.map((_,i) => a+4*i),group:0,cpuUs:1},
      {entry:b,entries:[b,b+4],group:1,cpuUs:2025},{entry:c,entries:[c],group:1,cpuUs:0}],
    edges:[{from:a,to:b,transfers:20,kind:'direct'},{from:a,to:b,transfers:100000,kind:'indirect'},
      {from:b,to:a,transfers:11,kind:'direct'},{from:b,to:c,transfers:17,kind:'direct'},
      {from:c,to:b,transfers:12,kind:'direct'}]
  });
  assert.deepEqual(JSON.parse(JSON.stringify(result)),result);
  assert.deepEqual(fixture(records.toReversed()).run().edges,result.edges);
});

test('indirect thresholds apply before pooling and count only the exact dominant key', () => {
  const {edges} = fixture([
    indirect(b,99000,c,700,300),indirect(c,1000,b+4,199000),
    indirect(c,98999,b,1,1000),indirect(b,99999),indirect(a,200000),
    indirect(absent,100000),indirect(b,10,c,10,100000)
  ]).run();
  assert.deepEqual(edges.filter(e => e.kind === 'indirect'),
    [{from:a,to:b,transfers:298000,kind:'indirect'}]);
});

test('rejects changed evidence, discontiguous modules and overflowing weights', () => {
  for (const mutate of [
    f => f.control.profile.bodies[0].entries.reverse(),
    f => f.probe.row.result.preparation.prepared.planDigest = 'f'.repeat(64),
    f => ++f.probe.row.result.rustHits,
    f => f.probe.profile.bodies[0].sites[0].local = true
  ]) {
    const f = fixture([direct(b,1)]);
    mutate(f);
    assert.throws(f.run);
  }
  const f = fixture([direct(b,1)]);
  f.probe.profile.bodies.push(owner(a,absent,[direct(a,0,true)]));
  const p = f.probe.row.result.preparation.prepared;
  ++p.rust.bodies;
  ++p.rust.calls;
  ++p.rust.sites;
  ++p.entries;
  ++f.control.row.result.preparation.prepared.entries;
  assert.throws(f.run,/Discontiguous/);
  assert.throws(fixture([direct(b,0xffffffff),direct(b,1)]).run,/bounds/);
  assert.throws(fixture([direct(b,1)],[1,5000000]).run,/bounds/);
});

test('loader rejects unknown scenes and suppresses path and parser diagnostics', () => {
  assert.throws(() => placementProfile('private','F'),{message:'Expected a placement scene'});
  assert.throws(() => placementProfile('private-does-not-exist','A'),{message:'Could not verify placement profile'});
});
