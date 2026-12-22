// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {localReturns,placementCosts} from './desktop/machine/placement-costs.mjs';

const x = 0x80001000, y = x+128, z = y+128, w = z+128;
const hex = n => n.toString(16).padStart(8,'0');
const blr = 0x4e800020, blrl = blr+1;
const call = (pc,target) => 0x48000001+(target-pc);

function direct(pc,target,invoked,local) {
  const refused = local ? 0 : 3;
  return {kind:'direct',pc,target,lr:pc+4,invoked,local,refused,chained:local ? 0 : invoked-refused,
    nested:2,outer:invoked-2,resumed:invoked-1,redispatched:1,propagated:0,mismatched:1,
    capped:0,budget:0};
}

function indirect(pc,target1,first,target2 = null,second = 0,other = 0) {
  return {kind:'indirect',pc,budget:1,target1,first,target2,second,other};
}

function owner(group,entries,ops,lengths,sites = []) {
  return {name:'r'+hex(group)+'_f'+hex(entries[0]),entries,ops,lengths,sites,skipped:0,bytes:300};
}

// Build CPU ranks independently from module order and primary entries.
function arm(k,adjust) {
  const grouped = k !== 'A';
  const caller = owner(x,[x,x+4,x+8,x+12,x+16,x+20],
    [[x,call(x,y+4)],[x+4,0x38630001],[x+8,blrl],[x+8,blrl],
      [x+12,call(x+12,z)],[x+16,call(x+16,w)],[x+20,0x4e800421]],
    [1,2,1,1,1,1],[
      direct(x,y+4,123,grouped),
      grouped ? indirect(x+4,z,700,y+4,99000,300) : indirect(x+4,y+4,99000,z,700,300),
      indirect(x+8,z,100000),
      direct(x+12,z,42,!grouped),
      direct(x+16,w,300,false),
      indirect(x+20,z,10,y,20,120000)
    ]);
  const callee = owner(grouped ? x : y,[y,y+4],[[y,blr],[y+4,blr]],[1,1]);
  const moved = owner(grouped ? z : x,[z],[[z,blr]],[1]);
  const unknown = owner(w,[w],null,undefined,[direct(w,x,11,false)]);
  const all = grouped ? [moved,unknown,caller,callee] : [caller,moved,callee,unknown];
  if (k === 'D') for (const b of all) b.bytes -= 25;
  adjust?.({caller,callee,moved,unknown,all});
  const ms = new Map([[x,grouped ? 5 : 8],[y,grouped ? 10 : 4],[w,3],[z,k === 'D' ? 7 : 2]]);
  const bodies = all.map(({name,entries,ops,bytes},id) => ({
    name,entries,entry:entries[0],ops,wasmBytes:bytes,id,ms:ms.get(entries[0])
  })).sort((a,b) => b.ms-a.ms);
  const sites = all.flatMap(b => b.sites);
  const skipped = all.reduce((n,b) => n+b.skipped,0);
  const prepared = {modules:3,entries:10,rust:{modules:3,mode:'hits',pass:'transfer',bodies:4,
    sites:sites.length,calls:sites.filter(s => s.kind === 'direct').length+skipped,skipped}};
  const hits = sites.reduce((n,s) => n+(s.invoked ?? s.first+s.second+s.other),0);
  return {bodies,totalMs:100,profile:{version:1,bodies:all},prepared,hits};
}

const fixture = adjust => ({A:arm('A'),B:arm('B'),D:arm('D',adjust)});

function hot() {
  const input = fixture();
  for (const a of Object.values(input)) {
    const caller = a.profile.bodies.find(b => b.entries[0] === x);
    const s = caller.sites[0];
    a.hits += 100000-s.invoked;
    Object.assign(s,{invoked:100000,outer:99998,resumed:99000,mismatched:1000,
      chained:s.local ? 0 : 100000-s.refused});
  }
  return input;
}

test('return screen uses exact public labels, matched sites and the expected-PC outcome', () => {
  const input = hot(), original = structuredClone(input);
  const result = localReturns(input);
  assert.deepEqual(input,original);
  assert.equal(result.local.invoked,100000);
  assert.equal(result.stable.resumed,99000);
  assert.equal(result.stable.redispatched,1);
  assert.deepEqual(result.stable.either,{owners:2,sampled:2,percent:15});
  assert.deepEqual(result.plainReturn,result.stable);
  const [path] = result.plainLeaders;
  assert.deepEqual(path.targetBlock,{words:1,returns:true});
  assert.equal(path.targetBlocks,2);
  assert.equal(path.continuationWords,2);
  assert.equal(path.A.local,false);
  assert.equal(path.D.local,true);
  for (const token of [hex(x),String(x),String(y),String(blr),'target1','entry','ops','name'])
    assert.ok(!JSON.stringify(result).includes(token));
  const s = input.B.profile.bodies.find(b => b.entries[0] === x).sites[0];
  ++s.mismatched; // One outcome beyond the invocation snapshot.
  assert.equal(localReturns(input).stable.sites,0);
  assert.equal(localReturns(input).paths.sites,1);
});

test('multiple labels and reciprocal calls count each sampled owner once across both roles', () => {
  const input = hot();
  for (const a of Object.values(input)) {
    const caller = a.profile.bodies.find(b => b.entries[0] === x);
    const callee = a.profile.bodies.find(b => b.entries[0] === y);
    const s = caller.sites[0];
    // Another caller label reaches the same target. The other entry
    // of that callee calls back into the original caller.
    a.hits += 2*s.invoked-caller.sites[3].invoked;
    caller.ops[4][1] = call(x+12,y+4);
    caller.sites[3] = {...s,pc:x+12,lr:x+16};
    callee.ops[0][1] = 0x48000001+((x-y) & 0x03fffffc);
    callee.sites.push({...s,pc:y,target:x,lr:y+4});
    ++a.prepared.rust.calls;
    ++a.prepared.rust.sites;
  }
  const {stable,plainReturn} = localReturns(input);
  assert.equal(stable.sites,3);
  assert.equal(stable.resumed,297000);
  assert.deepEqual(stable.callers,stable.callees);
  assert.deepEqual(stable.either,{owners:2,sampled:2,percent:15});
  assert.equal(plainReturn.sites,2);
  assert.deepEqual(plainReturn.callees,{owners:1,sampled:1,percent:10});
});

test('return screen rejects incomplete sources and distinguishes a conditional callee exit', () => {
  const input = hot();
  for (const a of Object.values(input)) {
    const body = a.profile.bodies.find(b => b.entries[0] === y);
    body.ops[1][1] = 0x4d820020;
  }
  const result = localReturns(input);
  assert.equal(result.stable.sites,1);
  assert.equal(result.plainReturn.sites,0);
  assert.equal(result.leaders[0].targetBlock.returns,false);
  const a = input.A;
  const body = a.profile.bodies.find(b => b.entries[0] === y);
  body.ops = a.bodies.find(b => b.entry === y).ops = null;
  delete body.lengths;
  assert.equal(localReturns(input).paths.sites,0);
  input.D.hits++;
  assert.throws(() => localReturns(input));
});

test('compares matching labels and whole-owner weights independently of ranks and sizes', () => {
  const input = fixture(({caller}) => ++caller.sites[0].resumed);
  const original = structuredClone(input);
  const result = placementCosts(input);
  assert.deepEqual(input,original);
  const {totals,unverified,direct,indirect} = result;
  assert.equal(totals.D.drift.total,1);
  assert.equal(totals.D.external.invoked,353);
  assert.deepEqual(unverified.A,{owners:1,sampled:1,percent:3,skipped:0,
    directSites:1,invoked:11,indirectSites:0,visits:0});
  assert.equal(direct.common,3);
  assert.equal(direct.external.A.invoked,423);
  assert.equal(direct.external.D.invoked,342);
  assert.equal(direct.external.D.resolved,336);
  assert.equal(direct.external.D.refused,6);
  assert.equal(direct.local.D.invoked,123);
  assert.equal(direct.local.D.resolved,0);
  assert.equal(direct.newlyLocal.A.resolved,120);
  assert.equal(direct.newlyExternal.B.invoked,42);
  assert.deepEqual(direct.external.D.callers,{owners:1,sampled:1,percent:5});
  assert.equal(direct.remaining.byCpu.length,1);
  const [first,second] = direct.remaining.byTransfers;
  assert.equal(first.targetVerified,false);
  assert.deepEqual([first.A.caller.rank,first.B.caller.rank,first.D.caller.rank],[1,2,3]);
  assert.equal(second.D.callee.rank,2);
  assert.equal(direct.grouped.byCpu[0].D.callee.rank,1);
  assert.equal(indirect.common,3);
  assert.equal(indirect.observed.D.visits,320030);
  assert.equal(indirect.observed.D.predictable.sites,2);
  assert.deepEqual(indirect.stable.D.predictable.dominant,{local:99000,external:100000,unmapped:0});
  assert.equal(indirect.newlyLocal.A.predictable.dominant.external,99000);
  assert.equal(indirect.newlyExternal.D.predictable.dominant.external,100000);
  assert.equal(indirect.grouped.byCpu[0].D.dominant,99000);
  assert.equal(indirect.grouped.byCpu[0].D.resolved,undefined);
  const text = JSON.stringify(result);
  assert.deepEqual(JSON.parse(text),result);
  for (const token of [hex(x),String(x),String(y),String(blrl),'target1','entry','lengths','ops','name'])
    assert.ok(!text.includes(token));
});

test('scanner loss and gain carry only measured counts, with CPU exposure on both sides', () => {
  const input = fixture(({caller}) => {
    caller.sites = [];
    caller.skipped = 3;
  });
  input.A = arm('A',({caller}) => caller.sites.splice(2,1));
  const {direct,indirect,totals} = placementCosts(input);
  assert.equal(direct.common,0);
  assert.equal(totals.D.skipped,3);
  assert.equal(direct.coverage.BtoD.lost.observed,465);
  assert.equal(direct.coverage.AtoD.lost.A.percent,8);
  assert.equal(direct.coverage.AtoD.lost.D.percent,5);
  assert.equal(indirect.coverage.AtoB.gained.observed,100000);
  assert.equal(indirect.coverage.AtoD.lost.sites,2);
  assert.equal(indirect.coverage.BtoD.lost.sites,3);
  assert.equal(indirect.coverage.BtoD.lost.B.owners,1);
  assert.equal(indirect.common,0);
});

test('unstable targets, warm slots, missing destinations and traffic below either cutoff stay separate', () => {
  for (const site of [
    indirect(x+4,y+4,99999),
    indirect(x+4,y+4,98999,z,0,1001),
    indirect(x+4,z,100000),
    indirect(x+4,z+4,100000)
  ]) {
    const {indirect:i} = placementCosts(fixture(({caller}) => caller.sites[1] = site));
    assert.equal(i.common,3);
    assert.equal(i.stable.D.sites,1);
    assert.equal(i.newlyLocal.D.sites,0);
    assert.equal(i.observed.D.predictable.dominant.unmapped,site.target1 === z+4 ? 100000 : 0);
  }
});

test('a missing source in any replay excludes that caller throughout, including its CPU and visits', () => {
  const input = fixture(({caller}) => Object.assign(caller,{ops:null,lengths:undefined}));
  const result = placementCosts(input);
  assert.equal(result.unverified.A.owners,2);
  assert.equal(result.unverified.A.percent,11);
  assert.equal(result.unverified.B.invoked,476);
  assert.equal(result.unverified.D.visits,320030);
  assert.equal(result.direct.common,0);
  assert.equal(result.indirect.coverage.BtoD.lost.sites,0);
  input.B.profile.bodies[2].ops[1][1]++;
  assert.throws(() => placementCosts(input));
});

test('rejects changed sources, ordered public entries, membership, counters and CPU rankings', () => {
  for (const change of [
    r => r.D = arm('A'),
    r => ++r.D.profile.bodies[2].ops[1][1],
    r => ++r.D.profile.bodies[2].lengths[0],
    r => r.D.profile.bodies[2].entries.reverse(),
    r => r.D.profile.bodies[2].sites[0].lr += 4,
    r => r.D.profile.bodies[2].sites[0].local = false,
    r => r.B.bodies.reverse(),
    r => ++r.A.hits
  ]) {
    const rows = fixture();
    change(rows);
    assert.throws(() => placementCosts(rows));
  }
});
