// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {test} from 'node:test';
import {placement} from './rust-regions/placement.js';
import {placementProof} from './rust-regions/placement-proof.js';

const a = 0x8000_0100, b = 0x8000_0200, c = 0x8000_0300, d = 0x8000_0400, tail = a+8;
const edge = (from,to,transfers,kind = 'direct') => ({from,to,kind,transfers});
const owner = (entry,group,cpuUs) => ({entry,entries:[entry,entry+4],group,cpuUs});
const member = entry => ({entry,ranges:[[entry,entry+32]],extraEntries:[entry+4],
  hash:'1'.repeat(16),sha256:'2'.repeat(64)});
const fragment = entry => ({entry,entries:[entry,entry+4],layout:5,heapBases:[64,128],
  code:Uint8Array.of(0,11),relocs:[]});

// Stub only the policy decision. Exercise both the binder and the real
// proof, with the same shallow copies that claimEntries returns.
function fixture({apply = true,continued = false,neighbor = c,select = [a,b],displaced = 11} = {}) {
  const functions = [a,neighbor,b,d].map(member);
  const owners = [owner(a,0,10),owner(neighbor,0,50),owner(b,1,20),owner(d,1,60)];
  const edges = [edge(a,b,800000),edge(b,a,300000,'indirect'),edge(neighbor,a,displaced),
    edge(b,d,17,'indirect')];
  if (continued) {
    owners.splice(2,0,owner(tail,0,30));
    edges.push(edge(a,tail,13),edge(tail,a,19,'indirect'),edge(tail,b,100000),
      edge(neighbor,tail,2000000,'indirect'));
  }
  const eligible = [];
  const policy = {
    begin_v1:() => 1,
    member_v1(i,group,enabled) {
      assert.equal(owners[i].group,group);
      eligible[i] = enabled;
      return 1;
    },
    edge_v1:() => 1,plan_v1:() => 1,
    cluster_v1:i => Number(select.includes(owners[i].entry))
  };
  const study = placement({owners,edges},apply,policy,placementProof());
  const units = [[0,1],[2,3]];
  const group = () => study.group({id:7,functions},units);
  function capture(indices,module = 7) {
    const members = indices.map(i => functions[i]);
    const fragments = members.map(m => fragment(m.entry));
    if (continued && indices.includes(0)) {
      const extra = fragment(tail);
      study.continuation(a,extra);
      fragments.push(extra);
    }
    study.capture({module,members},{fragments,refused:[]},
      fragments.map(f => ({...f,entries:f.entries.slice()})));
  }
  function run() {
    group();
    for (const indices of units.toReversed()) capture(indices);
  }
  return {study,group,capture,run,units,eligible,functions,owners};
}

test('preserves the frozen proposal, charges displaced links in both directions and accepts unit sorting', async () => {
  let control;
  for (const apply of [false,true]) {
    const f = fixture({apply});
    f.run();
    assert.deepEqual(f.units,apply ? [[1],[3],[0,2]] : [[0,1],[2,3]]);
    const receipt = await f.study.report();
    assert.equal(receipt.applied,apply);
    assert.equal('audit' in receipt,false);
    const proposal = [[7,[0,2].map(i => {
      const m = f.functions[i];
      return [m.entry,m.sha256,m.ranges,m.extraEntries];
    })]];
    const digest = createHash('sha256').update(JSON.stringify(proposal)).digest('hex');
    assert.deepEqual(receipt.plan,{clusters:1,moved:2,gained:800000,lost:11,
      indirectGained:300000,indirectLost:17,cpuUs:30,digest});
    const {audit,...rest} = await f.study.report({audit:true});
    assert.deepEqual(rest,receipt);
    assert.deepEqual(audit,{continuations:0,gained:800000,lost:11,indirectGained:300000,
      indirectLost:17,net:1099972,cpuUs:30});
    control ??= receipt.proof;
    assert.deepEqual(receipt.proof,control);
  }
});

test('audit counts continuations with their parent, including a reversal of the modeled gain', async () => {
  let control;
  for (const apply of [false,true]) {
    const f = fixture({apply,continued:true});
    f.run();
    assert.deepEqual(f.eligible,[1,1,0,1,1]);
    const {plan,audit,proof} = await f.study.report({audit:true});
    assert.equal(plan.moved,2);
    assert.equal(plan.cpuUs,30);
    assert.equal(plan.lost,24);
    assert.equal(plan.indirectLost,36);
    assert.deepEqual(audit,{continuations:1,gained:900000,lost:11,indirectGained:300000,
      indirectLost:2000017,net:-800028,cpuUs:60});
    control ??= {plan,audit,proof};
    assert.deepEqual({plan,audit,proof},control);
  }
});

test('overlapping cached and uncached aliases cannot move, even if selected by the policy', async () => {
  for (const neighbor of [a+12,0xc000_010c]) {
    const f = fixture({neighbor,select:[]});
    f.run();
    assert.deepEqual(f.eligible,[0,0,1,1]);
    assert.equal((await f.study.report({audit:true})).audit.net,0);
    const bad = fixture({neighbor});
    assert.throws(bad.group,/selection/);
    await assert.rejects(bad.study.report(),/coverage/);
  }
});

test('rejects a changed boundary, member order, image or extra capture even with the right total', async () => {
  for (const apply of [false,true]) {
    for (const fail of [
      f => f.capture(apply ? [0,1] : [0,2]),
      f => f.capture(f.units.at(-1).toReversed()),
      f => f.capture(f.units[0],8),
      f => {
        f.functions[f.units[0][0]].ranges[0][1] += 4;
        f.capture(f.units[0]);
      },
      f => {
        for (const unit of f.units) f.capture(unit);
        f.capture(f.units[0]);
      }
    ]) {
      const f = fixture({apply});
      f.group();
      assert.throws(() => fail(f),/realized unit/);
      await assert.rejects(f.study.report({audit:true}),/coverage/);
    }
    const missing = fixture({apply});
    missing.group();
    missing.capture(missing.units[0]);
    await assert.rejects(missing.study.report(),/coverage/);
  }
});

test('failed proposals, changed unselected rosters and dangling continuations cannot yield receipts', async () => {
  const single = fixture({select:[a]});
  assert.throws(single.group,/cluster/);
  await assert.rejects(single.study.report(),/coverage/);
  const loss = fixture({displaced:2000000});
  loss.run();
  await assert.rejects(loss.study.report(),/net transfers/);
  const changed = fixture();
  changed.owners[1].entries[1] += 4;
  assert.throws(changed.run,/training roster/);
  await assert.rejects(changed.study.report(),/coverage/);
  const misplaced = fixture({apply:false,continued:true});
  misplaced.group();
  const fragments = [fragment(a),fragment(c),fragment(tail)];
  misplaced.study.continuation(c,fragments[2]);
  assert.throws(() => misplaced.study.capture({module:7,members:misplaced.functions.slice(0,2)},
    {fragments,refused:[]},fragments),/continuation source/);
  await assert.rejects(misplaced.study.report(),/coverage/);
  const pending = fixture();
  pending.run();
  pending.study.continuation(a,fragment(tail));
  await assert.rejects(pending.study.report(),/incomplete/);
});
