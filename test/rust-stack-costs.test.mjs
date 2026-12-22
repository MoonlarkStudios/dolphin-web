// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {stackCosts,stackPrefix,stackSuffix} from './desktop/machine/stack-costs.mjs';

const update = 0x9421ffe0, save = 0x7c0802a6, restore = 0x7c0803a6;
const first = [update,save,0x90010024], last = [save,0x90010004,update];
const end = [0x80010024,restore,0x38210020,0x4e800020];

test('save orders require the same old SP + 4 slot and a valid aligned frame', () => {
  assert.equal(stackPrefix(first),'updateFirst');
  assert.equal(stackPrefix(last),'saveFirst');
  assert.equal(stackPrefix([save,last[1],0x94218000]),'saveFirst');
  for (const words of [
    first.slice(0,2),[update,save,last[1]],[save,first[2],update],
    [0x9421fffc,save,0x90010008],[0x94210000,save,0x90010004],
    [0x94210008,save,0x9001fffc],[update,save+1,first[2]],
    [update,save,0x90020024],[0x9401ffe0,save,first[2]],[save,...first]
  ]) assert.equal(stackPrefix(words),null);
});

test('restore suffix accepts either instruction order and rejects aliased or linked forms', () => {
  assert.ok(stackSuffix(end));
  assert.ok(stackSuffix([...first,end[0],end[2],restore,end[3]]));
  for (const words of [
    end.slice(1),end.with(0,0x80010020),end.with(0,0x80210024),end.with(1,save),
    end.with(2,0x38220020),end.with(3,end[3]+1),[end[0],restore,restore,end[3]]
  ]) assert.equal(stackSuffix(words),false);
});

const a = 0x80001000, b = a+1024;
const digest = 'a'.repeat(64);
function direct(pc,target,n,refused) {
  return {kind:'direct',pc,target,lr:pc+(pc===a ? 16 : 4),local:pc===a,invoked:n,
    outer:n,nested:0,budget:0,capped:0,chained:pc===a ? 0 : n-refused,refused,
    propagated:0,mismatched:0,resumed:n,redispatched:0};
}

function fixture() {
  const words = [...first,0x48000005,...last,0x4e800421,...end];
  const entries = [a,a+16,a+32], ops = words.map((w,i) => [a+4*i,w]);
  const owner = {name:'r80001000_f80001000',entries,ops,lengths:[4,4,4],bytes:240,skipped:0,
    sites:[direct(a,a+16,99999,0),{kind:'indirect',pc:a+16,budget:0,
      target1:a,target2:null,first:200000,second:0,other:0}]};
  const caller = {name:'r80001400_f80001400',entries:[b,b+4],ops:null,bytes:230,skipped:0,
    sites:[direct(b,a,100001,1),direct(b+4,a+32,500000,0)]};
  const sample = {id:0,name:owner.name,entry:a,entries,ops,wasmBytes:240,index:4,ms:3,periodMs:[3]};
  const cpuProfile = {fragments:{functions:1},estimatedMs:{fragment:3}};
  const guest = {periods:[{ticks:1}],thread:{all:{cpuMs:10,cpuProfile},periods:[{all:{cpuProfile}}]}};
  const stage = (pass,inputBytes,outputBytes,changes) => ({pass,fragments:2,changed:1,refused:1,
    inputBytes,outputBytes,removedLoads:0,foldedAdds:0,...changes});
  const batch = {digest,fragments:2,changed:2,refused:0,inputBytes:500,outputBytes:470,stages:[
    stage('guards',500,495,{guards:2}),stage('registers',495,485,{removedLoads:1,foldedAdds:1}),
    stage('branches',485,479,{redirected:1}),stage('repeat',479,484,{repeats:1,carried:1}),
    stage('tables',484,470,{tables:8})]};
  const prepared = {planDigest:digest,entries:5,modules:2,total:2,compiled:2,deferred:0,codeBytes:700,
    regionCompiler:{version:0x72c00025,mask:0x48270000,layout:0x225b3795},placement:{applied:true,batch}};
  const row = {host:'browser',scene:'B',placement:{id:'D',recipe:digest,build:digest},inputs:digest,
    cpus:'0-1',siblings:['0','1'],result:{browser:'test',guest,preparation:{prepared}}};
  const control = {row,guest,profile:{version:1,bodies:[sample],unmappedFragments:0,unmappedMs:0}};
  const probe = structuredClone({row,guest,profile:{version:1,bodies:[owner,caller]}});
  probe.row.host = 'transfer';
  probe.row.result.rustHits = 900000;
  Object.assign(probe.row.result.preparation.prepared,{codeBytes:950,
    rust:{mode:'hits',pass:'transfer',modules:2,bodies:2,sites:4,calls:3,skipped:0}});
  const original = structuredClone(control);
  delete original.row.placement;
  delete original.row.result.preparation.prepared.placement;
  const history = structuredClone({row:original.row,guest,profile:{version:1,bodies:[{
    name:owner.name,entries,ops,lengths:[4,4,4],hits:[100000,100001,0],activations:150000,misses:0,early:1}]}});
  history.row.host = 'multi';
  history.row.result.rustHits = 200001;
  Object.assign(history.row.result.preparation.prepared,{codeBytes:900,rust:{pass:'multi',mode:'hits',bodies:1,blocks:3}});
  return [control,probe,original,history];
}

test('routes target exact labels, count outside callers and separate tails from CPU', () => {
  const [control,probe] = fixture();
  const report = stackCosts(control,probe);
  const {prefix,suffix} = report;
  assert.deepEqual(report.multiMemory,{owners:1,blocks:3,percent:30});
  assert.deepEqual(prefix.hotRouted,{owners:1,blocks:1,percent:30});
  assert.equal(prefix.routed,199999);
  assert.equal(prefix.updateFirst.routed,100000);
  assert.equal(prefix.saveFirst.routed,99999);
  assert.equal(prefix.saveFirst.hotRouted.owners,0);
  assert.equal(prefix.tailDirect,99999);
  assert.equal(prefix.tailIndirect,200000);
  assert.equal(prefix.hotTail.blocks,1);
  assert.equal(prefix.blocks,2);
  assert.equal(prefix.percent,30);
  assert.equal(suffix.standalone.blocks,1);
  assert.equal(report.history,undefined);
  assert.doesNotMatch(JSON.stringify(report),/80001000|2147487744|aaaaaaaa/);
});

test('historical counters require all ordered source occurrences and exclude unmatched owners', () => {
  const f = fixture();
  const {history} = stackCosts(...f);
  assert.deepEqual(history.prefix,{visits:200001,hot:{owners:1,blocks:2,percent:30}});
  assert.equal(history.suffix.visits,0);
  for (const old of f.slice(2)) old.profile.bodies[0].ops[11][1]++;
  const missing = stackCosts(...f).history;
  assert.equal(missing.unmatched.percent,30);
  assert.equal(missing.prefix.visits,0);
  assert.equal(missing.prefix.hot.owners,0);
});

test('rejects wrong placement, mixed builds, altered membership and counter drift', () => {
  for (const change of [
    f => f[0].row.placement.id = 'A',
    f => f[1].row.placement.build = 'b'.repeat(64),
    f => f[0].row.result.preparation.prepared.placement.batch.changed++,
    f => f[1].profile.bodies[0].lengths.pop(),
    f => f[1].row.result.rustHits++,
    f => f[3].profile.bodies[0].hits[0]++,
    f => f[2].row.inputs = 'c'.repeat(64)
  ]) {
    const f = fixture();
    change(f);
    assert.throws(() => stackCosts(...f));
  }
});
