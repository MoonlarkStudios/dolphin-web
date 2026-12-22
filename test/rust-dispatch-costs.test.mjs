// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {test} from 'node:test';
import {dispatchCosts,registerRunRecipe,selectRegisterRuns} from './desktop/machine/dispatch-costs.mjs';

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const hex = n => n.toString(16).padStart(8,'0');
const a = 0x80000000, b = a+32, c = 64;
const name = (group,entry) => 'r'+hex(group)+'_f'+hex(entry);
const digest = 'f'.repeat(64);

// Assembly order a,b,c differs from counter order c,a,b. a targets a
// secondary entry in its own module, b an external owner, c an unowned PC.
// Explicit signed/unsigned LEBs check both function and PC encodings.
const prefix = (pc,index) => [32,0,40,2,0,65,...pc,70,4,64,32,0,18,...index,11];
const candidate = [
  [a,129,prefix([0xa4,0x80,0x80,0x80,0x78],[129,1])],
  [b,127,prefix([192,0],[127])],
  [c,4,prefix([0],[4])]
];

function fixture() {
  const owners = [{entry:a,entries:[a],group:0},{entry:b,entries:[b,b+4],group:0},
    {entry:c,entries:[c],group:1}];
  const profile = {scene:'E',owners,edges:[],inputs:digest,cpus:'0-3',siblings:['0','1','2','3'],browser:'test'};
  const roster = owners.map(({entries,entry,group}) => ({
    entries,name:name(group ? c : a,entry),ops:null,bytes:300,skipped:0,sites:[]}));
  roster[0].sites.push({kind:'direct',pc:a,local:false,target:c,lr:a+4,budget:0,capped:0,
    invoked:1,outer:1,nested:0,chained:1,refused:0,propagated:0,mismatched:0,resumed:1,redispatched:0});
  const bodies = [0,2].map((id,i) => ({
    ...roster[id],id,index:i ? 5 : 128,entry:owners[id].entry,wasmBytes:300,ms:3-i,periodMs:[3-i]}));
  const cpuProfile = {fragments:{functions:2},estimatedMs:{fragment:5}};
  const preparation = {prepared:{
    placement:{applied:true,proof:{claimed:3,digest},batch:{fragments:3,outputBytes:900,digest},
      audit:{gained:0,lost:0,indirectGained:0,indirectLost:0},outputTables:{digest}},
    planDigest:digest,compiled:2,total:2,deferred:0,modules:2,entries:4,codeBytes:1000,bytes:1200,
    invalid:0,declined:0,stale:0,regionCompiler:{version:0x72c00025,mask:0x48270000,layout:0x225b3795}}};
  const guest = {periods:[{ticks:1}],regions:{bytes:1000,installed:2,mapped:4},
    thread:{all:{cpuMs:10,cpuProfile},periods:[{all:{cpuProfile}}]}};
  const row = {host:'browser',scene:profile.scene,inputs:digest,cpus:profile.cpus,siblings:profile.siblings,
    placement:{id:'D',recipe:hash(profile),build:digest},result:{browser:profile.browser,guest,preparation}};
  const control = {row,guest,profile:{version:1,bodies,unmappedFragments:0,unmappedMs:0}};
  const transfer = structuredClone({row,guest,profile:{version:1,bodies:roster}});
  transfer.row.host = 'transfer';
  transfer.row.result.rustHits = 1;
  Object.assign(transfer.row.result.preparation.prepared,{codeBytes:1100,bytes:1300,
    rust:{mode:'hits',pass:'transfer',modules:2,bodies:3,sites:1,calls:1,skipped:0}});
  transfer.guest.regions.bytes = 1100;
  function marked(mode,added,rustDispatch) {
    const result = structuredClone(row.result);
    result.rustDispatch = rustDispatch;
    result.rustHits = rustDispatch.reduce((n,r) => n+r[1],0);
    const dispatchExit = {mode,added,roster:digest,sites:3,skipped:0,sources:hash([c,a,b])};
    Object.assign(result.preparation.prepared,{codeBytes:1000+added,bytes:1200+added,
      dispatchExit,gather:{mode:'control',added:0}});
    result.guest.regions.bytes += added;
    return result;
  }
  const P = marked('train',300,[[c,100000,0,100000,0,0,0],
    [a,100000,b,0,b+4,90000,10000],[b,100000,c,100000,0,0,0]]);
  const H = marked('verify',200,[[c,100,0,90,0,0,10],[a,700,0,600,0,0,100],[b,300,0,250,0,0,50]]);
  Object.assign(H.preparation.prepared.dispatchExit,{local:1,external:2,
    recipe:hash([[c,0],[a,b+4],[b,c]]),candidate:hash(candidate)});
  return {profile,P,H,control,transfer,run:() => dispatchCosts(profile,P,H,control,transfer)};
}

test('H hits use the exact local function or stub and separate sampled exposure',() => {
  const report = fixture().run();
  assert.deepEqual(report.all,{sites:3,visits:1100,hits:940,
    sampledSources:2,wholeSourcePercent:50,unsampledHits:250});
  assert.deepEqual(report.local,{sites:1,visits:700,hits:600,
    sampledSources:1,wholeSourcePercent:30,unsampledHits:0});
  assert.deepEqual(report.external,{sites:2,visits:400,hits:340,
    sampledSources:1,wholeSourcePercent:20,unsampledHits:250});
  assert.equal(report.unownedWithinExternal.hits,90);
  assert.deepEqual(report.hitPercent,{top1:60000/940,top5:100,top10:100});
  assert.doesNotMatch(JSON.stringify(report),/80000000|21474836|ffffffff|_f|recipe|digest/);
});

test('rejects stale training, unsorted H rows, mistaken route counts and changed machine targets',() => {
  for (const change of [
    f => f.P.rustHits++,
    f => f.P.rustDispatch[0][2] = a,
    f => f.H.rustDispatch.reverse(),
    f => f.H.rustDispatch[1][3]++,
    f => f.H.preparation.prepared.dispatchExit.local++,
    f => f.H.preparation.prepared.dispatchExit.candidate = hash(candidate.toReversed()),
    f => f.H.preparation.prepared.dispatchExit.sources = hash([a,b,c]),
    f => f.P.preparation.prepared.dispatchExit.roster = hash([]),
    f => f.control.profile.bodies[0].index++,
    f => f.control.profile.bodies[1].index = 0
  ]) {
    const f = fixture();
    change(f);
    assert.throws(f.run);
  }
});

test('a selected source module must have an index witness even for external hits',() => {
  const {control,run} = fixture();
  control.profile.bodies.pop();
  const {cpuProfile} = control.guest.thread.all;
  cpuProfile.fragments.functions = 1;
  cpuProfile.estimatedMs.fragment = 3;
  assert.throws(run,/Inconsistent dispatch captures/);
});

test('require matching replay, all entries, normalized sizes and identical lowering',() => {
  for (const change of [
    f => f.profile.inputs = 'a'.repeat(64),
    f => f.control.row.placement.id = 'B',
    f => f.P.guest.hash = 'changed',
    f => f.H.preparation.prepared.placement.batch.outputBytes++,
    f => f.control.row.result.preparation.prepared.placement.outputTables.digest = hash([]),
    f => f.transfer.profile.bodies[1].entries[1] += 4,
    f => f.H.preparation.prepared.bytes++,
    f => f.P.preparation.prepared.gather.added++,
    f => f.H.preparation.prepared.dispatchExit.added++,
    f => f.control.guest.regions.installed--
  ]) {
    const f = fixture();
    change(f);
    assert.throws(f.run);
  }
});

// Two parts of one helper share a module. A separate caller can enter
// the unsampled second part even though the first predicts it as well.
function chainFixture(opcode = 36) {
  const f = fixture();
  const {profile,P,H,control,transfer} = f;
  const [head,tail,caller] = transfer.profile.bodies;
  const [site] = head.sites.splice(0);
  caller.sites.push({...site,pc:c,lr:c+4,target:b});
  const ops = helperOps(a,opcode);
  Object.assign(head,{ops:ops.slice(0,8),lengths:[8]});
  Object.assign(tail,{ops:ops.slice(8),lengths:[11],entries:[b]});
  control.profile.bodies[0].ops = head.ops;
  profile.owners[1].entries = [b];
  for (const {row} of [control,transfer]) row.placement.recipe = hash(profile);
  for (const result of [control.row.result,transfer.row.result,P,H]) {
    result.guest.regions.mapped = 3;
    result.preparation.prepared.entries = 3;
  }
  P.rustDispatch[1] = [a,100000,0,0,b,100000,0];
  Object.assign(H.preparation.prepared.dispatchExit,{
    recipe:hash([[c,0],[a,b],[b,c]]),
    candidate:hash([[a,129,prefix([160,128,128,128,120],[129,1])],...candidate.slice(1)])
  });
  return f;
}

test('counts exact consecutive helpers, excluding the tail prediction from link hits',() => {
  for (const opcode of [32,36]) {
    const {wordChains} = chainFixture(opcode).run();
    assert.equal(wordChains.chains.length,1);
    const [chain] = wordChains.chains;
    assert.equal(chain.direction,opcode === 32 ? 'load' : 'store');
    assert.deepEqual(chain.ownerLengths,[8,11]);
    assert.deepEqual(chain.localAfter,[1]);
    assert.deepEqual(chain.selectedAfter,[1]);
    assert.deepEqual(chain.training,{visits:100000,knownNext:100000,tailDispatches:100000});
    assert.deepEqual(chain.selected,{...chain.selectedLocal,hitsIntoTail:600,hitsLastTwo:600});
    assert.equal(chain.selected.hits,600);
    assert.equal(chain.wholeOwnerPercent,30);
    assert.equal(chain.tailSampled,false);
    assert.equal(chain.transfers.directEntries,1);
    assert.equal(chain.transfers.chained,1);
    assert.doesNotMatch(JSON.stringify(wordChains),/80000000|21474836|_f|recipe|digest/);
  }
});

test('keeps cold prefixes and unsampled tails when neither has selected chain links',() => {
  const {P,H,run} = chainFixture();
  --P.rustDispatch[1][1];
  --P.rustDispatch[1][5];
  --P.rustHits;
  H.rustHits -= H.rustDispatch.splice(1,1)[0][1];
  Object.assign(H.preparation.prepared.dispatchExit,{local:0,recipe:hash([[c,0],[b,c]]),
    candidate:hash(candidate.slice(1))});
  const [chain] = run().wordChains.chains;
  assert.deepEqual(chain.ownerLengths,[8,11]);
  assert.equal(chain.training.knownNext,99999);
  assert.equal(chain.selected.hits,0);
  assert.equal(chain.wholeOwnerPercent,30);
});

test('keeps adjacent update stores and unknown owners separate from verified helpers',() => {
  const {P,H,transfer,control,run} = fixture();
  P.rustDispatch[0][2] = c+4;
  Object.assign(H.preparation.prepared.dispatchExit,{recipe:hash([[c,c+4],[a,b+4],[b,c]]),
    candidate:hash([...candidate.slice(0,2),[c,4,prefix([196,0],[4])]])});
  assert.deepEqual(run().wordChains.adjacent,{hits:90,unverifiedHits:90,updateStoreHits:0});
  const ops = [[c,0x9421fff0]];
  Object.assign(transfer.profile.bodies[2],{ops,lengths:[1]});
  control.profile.bodies[1].ops = ops;
  const {adjacent,chains} = run().wordChains;
  assert.deepEqual(adjacent,{hits:90,unverifiedHits:0,updateStoreHits:90});
  assert.deepEqual(chains,[]);
});

test('ignores partial, misaligned, mixed, updating and non-returning sequences',() => {
  for (const [i,mask] of [[0,1],[3,1<<16],[4,1<<21],[12,4<<26],[16,1<<26],[18,1]]) {
    const f = chainFixture();
    const op = f.transfer.profile.bodies[i < 8 ? 0 : 1].ops[i < 8 ? i : i-8];
    op[1] = (op[1]^mask) >>> 0;
    assert.deepEqual(f.run().wordChains.chains,[]);
  }
  const f = chainFixture();
  const tail = f.transfer.profile.bodies[1];
  tail.ops = null;
  delete tail.lengths;
  assert.deepEqual(f.run().wordChains.chains,[]);
});

function helperOps(entry,opcode) {
  const words = Array.from({length:18},(_,i) =>
    (opcode*2**26+(i+14)*2**21+11*2**16+65536-72+4*i) >>> 0);
  words.push(0x4e800020);
  return words.map((w,i) => [entry+4*i,w]);
}

function selection(extra = 0,splitGroups = false,first = 13) {
  const P = [], H = [], bodies = [], samples = [], groups = [], modules = new Map();
  function part(ops) {
    return {ops,entries:[ops[0][0]],bytes:100};
  }
  function split(entry,opcode) {
    const ops = helperOps(entry,opcode);
    for (const [i,n] of [[first,1_000_000],[first+1,2_000_000]]) {
      const pc = entry+i*4;
      P.push([pc,n,0,0,pc+4,n,0]);
      H.push([pc,n,0,n,0,0,0]);
    }
    return [part(ops.slice(0,first)),part(ops.slice(first,first+1)),
      part(ops.slice(first+1,first+2)),part(ops.slice(first+2))];
  }
  function add(owners) {
    const entries = owners.map(o => o.entries[0]);
    groups.push(entries);
    const hash = String(groups.length).repeat(64);
    samples.push({id:bodies.length,index:4,digest:hash});
    const mod = {inner:2,bodies:new Map([[1,{}],[2,{}],[3,{}]]),names:new Map(),
      entries:Uint32Array.from(entries.toSorted((x,y) => x-y))};
    for (const [i,o] of owners.entries()) {
      o.name = name(Math.min(...entries),o.entries[0]);
      mod.names.set(i+4,o.name);
      mod.bodies.set(i+4,{code:new Uint8Array(o.bytes)});
      bodies.push(o);
    }
    modules.set(hash,mod);
  }
  const l = split(a,32), s = split(a+512,36);
  const others = Array.from({length:extra},(_,i) => part([[a+1024+4*i,0x60000000]]));
  add([l[2],s[2],l[1],splitGroups ? s[3] : s[1],l[0],s[0],...others]);
  add([splitGroups ? s[1] : s[3],l[3]]);
  return {P,H,l,s,bodies,samples,groups,modules:[...modules.values()],
    run:() => selectRegisterRuns(bodies,samples,P,H,d => modules.get(d))};
}

test('selects both verified suffixes and keeps cold owners in assembly order',() => {
  const {run,groups,l,s} = selection();
  const entries = parts => parts.slice(1).map(p => p.entries[0]);
  assert.deepEqual(run(),{groups,chains:[
    {entries:entries(s),stores:true},{entries:entries(l),stores:false}
  ]});
});

test('rejects partial, colder, ambiguous, split and unsupported register runs',() => {
  assert.equal(selection(18).run().groups[0].length,24);
  assert.throws(selection(19).run,/Inconsistent dispatch captures/);
  assert.throws(selection(0,true).run,/Inconsistent dispatch captures/);
  for (const first of [12,14]) assert.throws(selection(0,false,first).run,/Inconsistent dispatch captures/);
  for (const mutate of [
    f => f.H.pop(),
    f => f.H[0][1]++,
    f => { f.H[0][1]--; f.H[0][3]--; },
    f => f.H.push([a,2_000_000,0,2_000_000,0,0,0]),
    f => f.P[0][4] += 4,
    f => f.P[0][5]--,
    f => f.l[0].ops[0][1]++,
    f => f.l[1].ops[0][1] ^= 1<<26,
    f => f.s[3].ops.pop(),
    f => f.l[2].entries.push(f.l[1].entries[0]),
    f => f.s[1].name = name(256,f.s[1].entries[0]),
    f => f.samples.pop(),
    f => f.modules[0].entries[2]++,
    f => f.modules[0].names.set(8,'unverified'),
    f => f.modules[1].bodies.delete(5),
    f => f.modules[1].bodies.get(5).code = new Uint8Array(99)
  ]) {
    const f = selection();
    mutate(f);
    assert.throws(f.run,/Inconsistent dispatch captures/);
  }
});

test('recipe failures never expose the requested scene or capture path',async () => {
  for (const scene of ['E','invalid-private-scene']) {
    await assert.rejects(registerRunRecipe('missing-private-path','','',scene),
      {message:'Could not verify register run recipe'});
  }
});
