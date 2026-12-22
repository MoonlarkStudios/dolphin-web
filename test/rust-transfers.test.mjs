// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {checkTransfers,studyTransfers} from './desktop/machine/transfers.mjs';

const a = 0x80001200, b = a+64, c = b+64;
const blr = 0x4e800020, blrl = blr+1, bctrl = 0x4e800421;
const hex = n => n.toString(16).padStart(8,'0');

function owner(module, entries, ops, lengths, sites) {
  return {name:'r'+hex(module)+'_f'+hex(entries[0]),entries,ops,lengths,sites,bytes:400,skipped:0};
}

function fixture() {
  const call = {kind:'direct',pc:a,local:false,target:b,lr:a+4,budget:4,capped:2,
    invoked:37,outer:7,nested:30,chained:36,refused:1,propagated:1,mismatched:20,
    resumed:16,redispatched:5};
  // Two distinct labels share one blrl, including the same guest LR.
  const link = {kind:'indirect',pc:a+4,budget:1,first:1000,target1:c,second:99000,target2:b,other:0};
  const suffix = {...link,pc:a+8,first:100000,target1:b,second:0,target2:null};
  const source = owner(a,[a,a+4,a+8],[[a,0x48000041],[a+4,0x38630001],[a+8,blrl],[a+8,blrl]],
    [1,2,1],[call,link,suffix]);
  const local = {...call,pc:c,target:b,lr:c+4,local:true,chained:0,refused:0};
  const target = owner(b,[b],[[b,blr]],[1],[]);
  const sibling = owner(b,[c],null,undefined,[local]);
  const all = [source,target,sibling];
  const profile = {version:1,bodies:all};
  const bodies = all.slice(0,2).map(({name,entries,ops,bytes},id) => ({
    name,entry:entries[0],entries:entries.slice(),ops:structuredClone(ops),wasmBytes:bytes,
    id,ms:id ? 2 : 4,index:id+4,periodMs:[id ? 2 : 4]
  }));
  const prepared = {modules:2,entries:5,rust:{mode:'hits',pass:'transfer',
    modules:2,bodies:3,sites:4,calls:2,skipped:0}};
  const run = (hits=200074) => checkTransfers(bodies,100,profile,prepared,hits);
  return {call,link,suffix,local,source,target,sibling,all,profile,bodies,prepared,run};
}

test('binds overlapping sites by label, counts each sampled owner once and hides identities', () => {
  const {run,source} = fixture();
  const result = run();
  assert.deepEqual(result.predictable,{owners:1,percent:4,sites:2,visits:200000,
    dominant:199000,shortBlr:199000,singleBlr:199000});
  assert.deepEqual(result.verified,{owners:2,sampled:2,percent:6,direct:37,indirect:200000});
  assert.deepEqual(result.unknown,{owners:1,sampled:0,percent:0,direct:37,indirect:0});
  assert.equal(result.byCpu[0].rank,1);
  assert.equal(result.byTransfers[1].rank,null);
  assert.equal(result.external.nested,30);
  assert.equal(result.external.mismatched,20);
  assert.equal(result.local.chained,0);
  assert.equal(result.indirect.blrl,200000);
  assert.ok(result.indirectSites.every(site => site.targetRank === 2 && site.kind === 'blrl'));
  for (const token of [source.name,hex(a),String(a),String(b),String(blrl),'target1','entries','ops'])
    assert.ok(!JSON.stringify(result).includes(token));
});

test('rejects missing control identities, inaccurate receipts and unclaimed or duplicate labels', () => {
  for (const change of [
    f => ++f.bodies[0].wasmBytes,
    f => ++f.bodies[0].id,
    f => f.bodies[0].entries.reverse(),
    f => f.bodies[0].ops.pop(),
    f => f.bodies[0].ops = null,
    f => f.bodies.push(f.bodies[0]),
    f => f.all.push(f.all[0]),
    f => f.sibling.entries.push(b),
    f => f.sibling.name = f.source.name,
    f => f.link.pc = a,
    f => f.suffix.pc = b,
    f => f.source.sites.reverse(),
    f => ++f.profile.version,
    f => ++f.prepared.modules,
    f => ++f.prepared.entries,
    ...['modules','sites','calls','bodies','skipped'].map(k => f => ++f.prepared.rust[k])
  ]) {
    const f = fixture();
    change(f);
    assert.throws(() => f.run());
  }
  assert.throws(() => fixture().run(200073));
});

test('checks unsampled sources, overlapping words, signed call targets, LR and module placement', () => {
  function example() {
    const f = fixture();
    // A negative relative displacement reaches a sibling in the same group.
    f.sibling.ops = [[c,0x4bffffc1]];
    f.sibling.lengths = [1];
    return f;
  }
  assert.equal(example().run().verified.owners,3);
  for (const change of [
    f => ++f.sibling.lengths[0],
    f => f.sibling.ops[0][1] ^= 1,
    f => f.sibling.ops[0][1] ^= 2,
    f => f.sibling.ops[0][0] += 4,
    f => f.local.lr += 4,
    f => f.local.target += 4,
    f => f.local.local = false,
    f => f.local.refused = 1,
    f => f.source.lengths = [1,1,2],
    f => f.source.ops[3][1] = bctrl,
    f => f.source.ops[2][1] = f.source.ops[3][1] = blr
  ]) {
    const f = example();
    Object.assign(f.bodies[0], {ops:structuredClone(f.source.ops)});
    change(f);
    f.bodies[0].ops = structuredClone(f.source.ops);
    assert.throws(() => f.run());
  }
});

test('counts the residual bin conservatively and permits stable keys left by warmup', () => {
  const {link,suffix,run,source,bodies} = fixture();
  source.ops[2][1] = source.ops[3][1] = bctrl;
  bodies[0].ops = structuredClone(source.ops);
  Object.assign(link,{first:0,second:0,other:100000});
  Object.assign(suffix,{first:98999,second:1001,target2:c});
  const {predictable,indirect} = run();
  assert.equal(predictable.sites,0);
  assert.equal(indirect.other,100000);
  assert.equal(indirect.bctrl,200000);
  for (const change of [
    {target1:null}, {target2:null}, {target2:c}, {target2:b+1}, {first:-1},
    {second:0.5}, {first:null}, {other:Number.MAX_SAFE_INTEGER}
  ]) {
    const f = fixture();
    Object.assign(f.link,change);
    assert.throws(() => f.run());
  }
});

test('validates invocation sums and bounds total absolute drift without cancellation', () => {
  const {call,local,run} = fixture();
  call.refused += 1;
  call.mismatched += 1;
  local.mismatched -= 1;
  assert.deepEqual(run().drift,{stub:1,status:2,redispatch:0,total:3});
  call.propagated += 125;
  assert.equal(run().drift.total,128);
  call.propagated += 1;
  assert.throws(() => run(),/drift/);
  for (const change of [{outer:8},{nested:-1},{invoked:38},{chained:NaN},{budget:-1},
    {capped:Number.MAX_SAFE_INTEGER+1},{redispatched:150},{mismatched:null}]) {
    const f = fixture();
    Object.assign(f.call,change);
    assert.throws(() => f.run());
  }
});

test('checks the replay, source ledger, compiler, code-size growth and sampled CPU', () => {
  const {bodies,profile,prepared} = fixture();
  const cpuProfile = {fragments:{functions:2},estimatedMs:{fragment:6}};
  const guest = {periods:[{ticks:1}],thread:{all:{cpuMs:100,cpuProfile},periods:[{all:{cpuProfile}}]}};
  const plan = {planDigest:'a'.repeat(64),compiled:2,total:2,deferred:0,entries:5,modules:2,
    codeBytes:2000,regionCompiler:{version:0x72c00025,mask:0x48270000,layout:0x225b3795}};
  const row = {host:'browser',scene:'D',inputs:'b'.repeat(64),cpus:'1,2,3,4',siblings:[],
    result:{browser:'test',preparation:{prepared:plan}}};
  const control = {row,guest,profile:{version:1,bodies,unmappedFragments:0,unmappedMs:0}};
  const probe = {row:structuredClone(row),guest:structuredClone(guest),profile};
  probe.row.host = 'transfer';
  probe.row.result.rustHits = 200074;
  Object.assign(probe.row.result.preparation.prepared,prepared,{codeBytes:2050});
  assert.equal(studyTransfers(control,probe).scene,'D');
  for (const change of [
    p => p.row.inputs = 'c'.repeat(64),
    p => p.row.result.preparation.prepared.planDigest = 'd'.repeat(64),
    p => p.row.result.preparation.prepared.codeBytes = 2000,
    p => p.row.result.preparation.prepared.regionCompiler.mask = 0,
    p => p.row.result.browser = 'changed',
    p => p.guest.periods[0].ticks += 82000
  ]) {
    const clone = structuredClone(probe);
    change(clone);
    assert.throws(() => studyTransfers(control,clone));
  }
  ++bodies[0].ms;
  assert.throws(() => studyTransfers(control,probe));
});
