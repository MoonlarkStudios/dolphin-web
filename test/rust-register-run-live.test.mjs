// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {instrumentSites} from './gpr-traffic/emit.js';
import {bindRegisterRuns} from './rust-regions/register-run-live.js';

// Emulate only the scanner and emitter ABI. The installed-core oracle
// separately checks the actual Rust instructions and return protocol.
function worker(t) {
  const calls = [];
  t.mock.method(WebAssembly,'Instance',function(module,{region}) {
    const memory = new WebAssembly.Memory({initial:1});
    const view = new Uint32Array(memory.buffer);
    const exports = {memory,
      register_run_slot_v1(length,tail) {
        region.read(8,length);
        view.set([view[17],72,tail ? 4 : 1,124],128);
        region.publish(512,16);
        return 1;
      },
      register_run_v1(length,pc,singles) {
        region.read(8,length);
        calls.push([pc,singles]);
        assert.equal(length,singles+4);
        view.set([3,2,2],128);
        new Uint8Array(memory.buffer,524,10).set([2,64,65,128,128,128,128,0,26,11]);
        region.publish(512,22);
        return 1;
      }
    };
    exports.register_run_lanes_v1 = function(length,pc,singles) {
      const result = exports.register_run_v1(length,pc,singles);
      calls[calls.length-1].push('lanes');
      return result;
    };
    return {exports};
  });
  return calls;
}

function fixture(ram = 8192) {
  const buffer = new SharedArrayBuffer(65536), heap = new DataView(buffer);
  const heapBases = [ram,512], codegenMask = 0x48270000, layout = 0x225b3795;
  const core = {HEAPU8:new Uint8Array(buffer),_DolphinWeb_AotAnalysisForTest:() => 1024,
    _DolphinWeb_AotLayoutHash:() => layout,_DolphinWeb_AotRamReady:() => 1,
    _malloc:size => size === 64 ? 64 : 256,_free() {},
    _DolphinWeb_JitStateLayout:ptr => new Uint32Array(buffer,ptr,4).set([0,4,752,1])};
  const hash = '1'.repeat(16);
  const api = {coreHeapBases:() => heapBases.slice(),regionHash:() => hash,
    coreAotKeyParts:() => ({compilerVersion:0x72c00025,codegenMask})};
  const jobs = [];
  const chain = (pc,stores) => {
    const entries = [pc,pc+4,pc+8];
    for (const [i,entry] of entries.entries()) {
      const n = i === 2 ? 4 : 1, end = entry+4*n;
      const packet = new Uint32Array(13+12*n);
      packet.set([0x31414e41,packet.length,entry,codegenMask,layout,0x11111111,0x11111111,
        1,entry,end,n,i === 2 ? 4 : 0,n]);
      const address = ram+entry-0x80000000;
      for (let j = 0; j < n; ++j) {
        const r = 27+i+j, ret = r === 32;
        const word = ret ? 0x4e800020 :
          (stores ? 0x90000000 : 0x80000000) + r*0x200000 + 0xb0000 + 65536-4*(32-r);
        heap.setUint32(address+4*j,word);
        packet.set([entry+4*j,word,1,ret ? 0x942 : 0x944,0xffffffff,
          ret ? 0 : 2048+(stores ? 2**r : 0),ret || stores ? 0 : 2**r,0,0,0,0,+ret],13+12*j);
      }
      const code = new Uint8Array(192);
      code[17] = 2;
      new DataView(code.buffer).setUint32(60,entry,true);
      const fragment = {entry,code,entries:[entry],heapBases:heapBases.slice(),layout,
        relocs:[{kind:'hint',offset:72,likely:true},{kind:'dispatch',offset:160}]};
      jobs.push({packet,plan:{entry,hash,ranges:[[entry,end]]},result:{entry,fragment},address});
    }
    return {entries,stores};
  };
  const load = chain(0x80001000,false), save = chain(0x80001100,true);
  const recipe = {chains:[load,save],groups:[
    [save.entries[2],load.entries[1],save.entries[0]],
    [load.entries[0],save.entries[1],load.entries[2]]
  ]};
  function prepare(mode,observe = instrumentSites) {
    const study = bindRegisterRuns(core,api,null,{mode,recipe},observe);
    for (const {plan,result,packet} of jobs) {
      new Uint32Array(buffer,1024,packet.length).set(packet);
      study.capture(core,plan,result);
    }
    const claimed = recipe.groups.flat().map(pc => {
      const f = jobs.find(j => j.plan.entry === pc).result.fragment;
      return {...f,entries:f.entries.slice()};
    });
    const lowered = claimed.map(f => ({...f,code:f.code.with(80,1)}));
    return {study,claimed,lowered};
  }
  return {core,api,jobs,recipe,prepare,heap};
}

test('all arms bind identical sources and joint emission independent of live heap and order',async t => {
  const calls = worker(t);
  let source, emission;
  for (const [i,mode] of ['separate','joint','scalar','lanes','scalarProbe','lanesProbe'].entries()) {
    const {prepare,heap,recipe} = fixture(8192+256*i);
    const sites = [];
    const {study,claimed,lowered} = prepare(mode,input => {
      sites.push([input.entry,...input.sites.map(s => s.address)]);
      return instrumentSites(input);
    });
    calls.length = 0;
    const before = structuredClone(lowered);
    const separate = mode === 'separate', probe = mode.endsWith('Probe');
    const result = separate ? [
      ...study.lower(claimed.slice(3),lowered.slice(3)),
      ...study.lower(claimed.slice(0,3),lowered.slice(0,3))
    ] : study.lower(claimed,lowered);
    assert.deepEqual(lowered,before);
    assert.equal(calls.length,separate ? 0 : 4);
    assert.ok(calls.every(call => call.includes('lanes') === mode.startsWith('lanes')));
    const count = i < 2 ? 0 : 4;
    const entries = recipe.chains.toReversed().flatMap(c => c.entries.slice(0,2));
    const changed = result.filter(f => !lowered.includes(f));
    assert.deepEqual(changed.map(f => f.entry).sort(),count ? entries.toSorted() : []);
    const report = await study.report();
    source ??= report.source;
    emission ??= report.emission;
    const markers = changed.reduce((n,f) => n+f.code.length-202,0);
    assert.deepEqual(report,{mode,source,emission,changed:count,added:10*count,markers});
    assert.match(source,/^[0-9a-f]{64}$/);
    if (!separate) assert.match(emission,/^[0-9a-f]{64}$/);
    assert.equal(markers > 0,probe);
    const offsets = [64,80,96,112];
    assert.deepEqual(sites,probe ? entries.map((entry,i) => [entry,offsets[i],offsets[i]+8]) : []);
    assert.deepEqual(study.snapshot(),Array(8).fill(0));
    if (probe) {
      for (let j = 0; j < 8; ++j) heap.setBigUint64(64+8*j,BigInt(j+1),true);
      assert.deepEqual(study.snapshot(),[1,2,3,4,5,6,7,8]);
    }
  }
});

test('reject detached, stale or reordered claims and latch failure before reporting',async t => {
  worker(t);
  for (const change of [
    ({claimed}) => claimed.reverse(),
    ({lowered}) => lowered.pop(),
    ({claimed}) => claimed[0].code[81]++,
    ({claimed}) => claimed[0].entries.pop(),
    ({claimed}) => claimed[0].relocs[0].offset++,
    ({lowered}) => lowered[0].code[0]++,
    ({lowered}) => lowered[0].entries = lowered[0].entries.slice(),
    ({jobs}) => jobs[0].plan.hash = '0'.repeat(16),
    ({jobs}) => jobs[2].result.codeChanged = true,
    ({jobs,heap}) => heap.setUint32(jobs[3].address,0),
    ({core}) => core._DolphinWeb_AotRamReady = () => 0
  ]) {
    const f = fixture(), run = f.prepare('scalar');
    change({...f,...run});
    assert.throws(() => run.study.lower(run.claimed,run.lowered));
    await assert.rejects(run.study.report());
  }
  const {study,claimed,lowered} = fixture().prepare('separate');
  study.lower(claimed.slice(0,3),lowered.slice(0,3));
  await assert.rejects(study.report());
});

test('preparation rejects split or repeated units and source mutation during instrumentation',async t => {
  worker(t);
  const split = fixture().prepare('lanes');
  assert.throws(() => split.study.lower(split.claimed.slice(0,3),split.lowered.slice(0,3)));
  const repeated = fixture().prepare('joint');
  repeated.study.lower(repeated.claimed,repeated.lowered);
  assert.throws(() => repeated.study.lower(repeated.claimed,repeated.lowered));
  await assert.rejects(repeated.study.report());
  const f = fixture();
  const {study,claimed,lowered} = f.prepare('lanesProbe',input => {
    f.heap.setUint32(f.jobs[3].address,0);
    return instrumentSites(input);
  });
  assert.throws(() => study.lower(claimed,lowered));
  await assert.rejects(study.report());
});

test('separate controls still require complete single-owner analysis and exact words',t => {
  worker(t);
  for (const change of [
    f => f.recipe.chains[0].stores = true,
    f => f.recipe.groups[1].push(f.recipe.groups[0][0]),
    f => f.jobs[0].plan.ranges[0][1] += 4,
    f => f.jobs[0].packet[15]++,
    f => f.jobs[2].packet[11] = 0,
    f => f.jobs[2].packet[18]++,
    f => f.jobs[1].result.continuations = [{}],
    f => {
      const j = f.jobs[0];
      j.packet[14]++;
      f.heap.setUint32(j.address,j.packet[14]);
    }
  ]) {
    const f = fixture();
    change(f);
    assert.throws(() => f.prepare('separate'));
  }
});
