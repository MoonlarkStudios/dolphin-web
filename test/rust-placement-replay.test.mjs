// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {existsSync,readFileSync} from 'node:fs';
import {test} from 'node:test';
import {increment} from './gpr-traffic/emit.js';
import {chainAssembler} from './rust-regions/chain-stub.mjs';
import {transferMarkers} from './rust-regions/transfer-markers.js';
import {placementExits} from './desktop/machine/placement-exits.mjs';
import {verifyCapture,verifyRoster} from './desktop/machine/placement-replay.mjs';

function replay(id,host) {
  const marked = host === 'transfer', combined = id === 'D', apply = id !== 'A';
  const proof = {digest:'a'.repeat(64),members:5,fragments:5,entries:8,bytes:300,relocations:2};
  const plan = {digest:'b'.repeat(64),moved:2};
  const audit = {gained:500,lost:100,net:400};
  const tables = {digest:proof.digest,fres:0,frsqrte:0};
  const batch = {digest:'c'.repeat(64),fragments:5,changed:2};
  const outputTables = {...tables,digest:batch.digest};
  const codeBytes = combined ? 260 : 300;
  const base = {modules:2,total:2,compiled:2,entries:8,deferred:0,refused:0,codeBytes,bytes:codeBytes+10};
  const planDigest = (apply ? 'd' : 'e').repeat(64);
  const expected = {regions:base,plan,planDigest,proof,...(combined && {batch})};
  const config = {apply,combined,evidence:{...audit,tables},outputTables,
    control:apply ? undefined : expected,weighted:apply ? expected : undefined};
  const growth = marked ? 470 : 0;
  const prepared = {...base,planDigest,declined:0,invalid:0,stale:0,codeBytes:base.codeBytes+growth,
    bytes:base.bytes+growth,placement:{applied:apply,proof:{...proof,tables},plan,audit,
      ...(combined && {batch,outputTables})},
    ...(marked && {rust:{pass:'transfer',mode:'hits',modules:2,sites:4}})};
  const regions = {installed:2,mapped:8,bytes:prepared.codeBytes};
  return {config,prepared,regions,verify:() => verifyCapture(config,id,host,prepared,regions)};
}

test('every profile matches the measured pre-probe receipt and live installation',() => {
  for (const id of 'ABD') {
    const sample = replay(id,'browser'), counters = replay(id,'transfer');
    assert.deepEqual(sample.verify(),counters.verify());
    for (const host of ['browser','transfer']) for (const mutate of [
      f => f.regions.installed--,
      f => f.regions.mapped--,
      f => f.regions.bytes++,
      f => f.prepared.stale++,
      f => f.prepared.bytes++,
      f => f.prepared.placement.applied = !f.config.apply,
      f => f.prepared.planDigest = '9'.repeat(64),
      f => f.prepared.placement.proof.digest = '0'.repeat(64),
      f => {
        const n = (f.config.weighted ?? f.config.control).regions.codeBytes + 1;
        Object.assign(f.prepared,{codeBytes:n,bytes:n+10});
        f.regions.bytes = n;
      }
    ]) {
      const f = replay(id,host);
      mutate(f);
      assert.throws(f.verify);
    }
  }
});

test('CPU and transfer launches cannot be substituted or drop a lowering proof',() => {
  for (const host of ['browser','transfer']) {
    const f = replay('D',host);
    const other = host === 'browser' ? 'transfer' : 'browser';
    assert.throws(() => verifyCapture(f.config,'D',other,f.prepared,f.regions));
    assert.throws(() => verifyCapture(f.config,'B',host,f.prepared,f.regions));
    delete f.prepared.placement.outputTables;
    assert.throws(f.verify);
  }
});

test('match even unsampled transfer owners and charges to the training roster',() => {
  const owners = [4,8,12].map(entry => ({entry,group:entry === 12 ? 1 : 0,entries:[entry]}));
  const edges = [{from:4,to:8,kind:'direct',transfers:50},{from:4,to:12,kind:'indirect',transfers:65}];
  const proof = {claimed:3,fragments:3,bytes:18};
  const audit = {gained:0,lost:50,indirectGained:65,indirectLost:0};
  const roster = order => owners.map(({entries},i) =>
    ({entries:[...entries],name:'r0000000'+order[i]+'_f',bytes:6}));
  const check = (rows,options) => verifyRoster({owners,edges},rows,{proof,audit,...options});
  check(roster('112'));
  check(roster('121'),{applied:true});
  assert.throws(() => check(roster('111')));
  assert.throws(() => check(roster('123')));
  assert.throws(() => check(roster('121')));
  assert.throws(() => check(roster('112'),{applied:true}));
  assert.throws(() => check(roster('121'),{applied:true,batch:{outputBytes:17}}));
  assert.throws(() => check(roster('112').slice(1)));
  const changed = roster('112');
  changed[2].entries.push(16);
  assert.throws(() => check(changed));
  changed[2] = changed[0];
  assert.throws(() => check(changed));
});

function breakdown() {
  const bin = n => ({ms:n/2,samples:n});
  const cpuProfile = n => ({samples:20*n,estimatedMs:{regionControl:2*n,chain:3*n},controlParts:{
    regionControl:{dispatch:bin(0),inner:bin(n),exit:bin(3*n)},
    chain:{helper:bin(2*n),next:bin(n),slow:bin(n),runner:bin(2*n),lookup:bin(0)}
  }});
  const thread = {all:{cpuMs:30,cpuProfile:cpuProfile(3)},
    periods:[1,2].map(n => ({all:{cpuProfile:cpuProfile(n)}}))};
  const rust = {channels:true};
  const profile = {channels:{call:{chained:100,refused:2},dispatch:{chained:17,refused:0},
    jump:{chained:18,refused:7}}};
  const transfer = {profile,row:{result:{preparation:{prepared:{rust}}}}};
  return {thread,profile,rust,read:() => placementExits(thread,transfer,{external:{chained:99,refused:3}})};
}

test('exit breakdown keeps stub counters separate from both site drift and CPU samples',() => {
  const {cpu,exits,attempts,difference} = breakdown().read();
  assert.equal(attempts,144);
  assert.deepEqual(exits.dispatch,{chained:17,refused:0,attempts:17});
  assert.deepEqual(difference,{chained:1,refused:-1});
  assert.deepEqual(cpu.inner,{ms:1.5,samples:3,percent:5});
  assert.deepEqual(cpu.helper,{ms:3,samples:6,percent:10});
  for (const mutate of [
    f => delete f.profile.channels.jump,
    f => f.profile.channels.call.refused = -1,
    f => delete f.rust.channels,
    f => ++f.thread.all.cpuProfile.controlParts.chain.slow.samples,
    f => ++f.thread.all.cpuProfile.controlParts.chain.slow.ms,
    f => delete f.thread.periods[0].all.cpuProfile.controlParts,
    f => delete f.thread.all.cpuProfile.controlParts.regionControl.dispatch
  ]) {
    const fixture = breakdown();
    mutate(fixture);
    assert.throws(fixture.read);
  }
  const historic = breakdown();
  delete historic.rust.channels;
  delete historic.profile.channels;
  for (const w of [historic.thread,...historic.thread.periods]) delete w.all.cpuProfile.controlParts;
  assert.equal(historic.read(),undefined);
});

test('exit channels reserve disjoint i64 pairs and reject unknown routes',() => {
  const slots = {dispatch:16,jump:32,call:48};
  for (const value of [0,1,8,16,24,40,-8,undefined,2**32-8])
    assert.throws(() => transferMarkers(8,increment,{...slots,call:value}));
  const stub = [1,1,127,32,0,16,1,34,1,4,64,32,0,32,1,19,0,0,11,65,0,11];
  const marker = transferMarkers(8,increment,slots);
  for (const kind of [undefined,'other','exit'])
    assert.throws(() => marker.stub(stub,1,kind));
  assert.throws(() => transferMarkers(8,increment).stub(stub,1,'call'));
});

const path = (process.env.DOLPHIN_SOURCE || 'vendor/wasm-dolphin')+'/src/aot-region-module.js';
const skip = !process.env.DOLPHIN_SOURCE && !existsSync(path) && 'Set DOLPHIN_SOURCE to the pinned checkout';
test('channel stubs preserve entries and account for section width changes', {skip},async () => {
  const source = readFileSync(path,'utf8');
  const adapt = text => chainAssembler(text,{channels:true});
  for (const anchor of ['missing.stub','index = INNER;', '?? STUB;', 'append(b); }'])
    assert.throws(() => adapt(source.replaceAll(anchor,'changed')));
  const load = s => import('data:text/javascript;base64,'+Buffer.from(s).toString('base64'));
  const before = await load(source), after = await load(adapt(source));
  const opts = {memoryPages:24576,pcOffset:0,chain:true,fragmentEntries:true};
  const marker = transferMarkers(8,increment,{dispatch:16,jump:32,call:48});
  for (const n of [1,122,123,124,125,126,128]) {
    const fragments = Array.from({length:n},(_,i) => ({entry:4+4*i,
      code:Uint8Array.of(0,65,0,11),relocs:[]}));
    const calls = [], records = [];
    after.bindStudy({emit:(stub,slot,k) => {
      calls.push(k);
      return marker.stub(stub,slot,k);
    },record:(_,size,growth) => records.push([size,growth])});
    const a = before.assembleRegion(fragments,opts), b = after.assembleRegion(fragments,opts);
    assert.ok(WebAssembly.validate(b.bytes));
    assert.deepEqual(a.entries,b.entries);
    assert.deepEqual(calls,['dispatch','jump','call']);
    assert.deepEqual(records,[[b.bytes.length,b.bytes.length-a.bytes.length]]);
  }
});
