import assert from 'node:assert/strict';
import {test} from 'node:test';
import {guestCpuSampler, parseGuestSymbols, summarizeCpu} from './guest-cpu.mjs';

const map = `1:CachedInterpreter::Run()
2:CachedInterpreter::ExecuteOneBlock(bool)
3:CachedInterpreter::RunWasmBlock(PowerPC::PowerPCState&, X const&)
4:JitBaseBlockCache::Dispatch()
5:CachedInterpreter::FastInteger()
6:PowerPC::MMU::WriteToHardware()
7:CachedInterpreter::Jit(unsigned int)
8:CoreTiming::CoreTimingManager::Advance()
9:Other()
10:DolphinWeb_CachedInterpreterFpOp
11:Interpreter::fmulsx(Interpreter&, UGeckoInstruction)
12:fma
13:DolphinWeb_CachedInterpreterFma
14:guest_join::advance(int)
15:unsigned int guest_join::run<CachedInterpreter::ExecuteOneBlock(bool)::Step>(...)::__invoke(guest_join::Run&, unsigned int)
`;
const symbols = parseGuestSymbols(map);
const first = {pid:2, tid:3, ts:1000, tts:100};
const last = {pid:2, tid:3, ts:3000, tts:1100};
const node = (id, children = [], index = id, scriptId = '40') => ({
  id, children, callFrame:{functionName:'wasm-function[' + index + ']', scriptId}
});

function profile() {
  // Child nodes can precede their parents. Generated modules can reuse
  // core function indices, including when the runner is inlined.
  const nodes = [node(1,[2,8,9]), node(2,[3,4,5,7,11,17]), node(3,[6,10]), node(4,[14]),
    node(5), node(6), node(7,[12]), node(8,[13]), node(9), node(10,[],2,'41'), node(11,[],2,'42'),
    node(12,[],9), node(13,[],6), node(14,[],9),
    {id:15, callFrame:{functionName:'(program)', scriptId:'0'}},
    {id:16, children:[1,15,19], callFrame:{functionName:'(root)', scriptId:'0'}},
    node(17,[18],10), node(18,[],9), {id:19, callFrame:{functionName:'mark', scriptId:'0'}}];
  return {startTime:0, endTime:3100, nodes,
    samples:[3,2,19,3,2,10,11,12,13,14,5,6,9,15,2],
    timeDeltas:[500,500,350,750,-600,500,200,100,100,100,100,100,100,100,100]};
}

test('CPU estimation splits measured time per field and counts each sample only once', () => {
  const take = guestCpuSampler(profile(), symbols, first, last);
  const entry = {ts:1300, tts:200}, next = {ts:2000, tts:600};
  const a = take(first, entry, next), b = take(next, next, last);
  assert.equal(a.count, 1);
  assert.equal(a.beforeEntryCpuMs, .1);
  assert.equal(a.estimatedMs.dispatch, .4);
  assert.equal(b.count, 10);
  // A module may reuse core function indices. Its runner may be inlined.
  assert.deepEqual(b.estimatedMs, {generated:.1, fragment:0, regionControl:0, chain:0,
    runner:.05, dispatch:0, joinBoundary:0, lookup:.05, interpreter:.05,
    memory:.05, floatingPoint:0, jit:.05, timing:.05, other:.05, unknown:.05});
  const total = summarizeCpu([a,b].map(cpuProfile => ({cpuProfile})));
  assert.equal(total.samples, 11);
  assert.equal(total.unsampledFields, 0);
  const estimated = Object.values(total.estimatedMs).reduce((a,b) => a + b, 0);
  assert.ok(Math.abs(total.beforeEntryCpuMs + estimated - 1) < 1e-9);
});

test('join checks count core leaves separately from generated code and nested work', () => {
  const data = {...profile(), samples:[11,20,21,22], timeDeltas:[1000,200,200,200]};
  const generated = data.nodes.find(n => n.id === 11);
  generated.callFrame.functionName = 'wasm-function[14]';
  generated.children.push(20);
  data.nodes.push(node(20,[21],14), node(21,[22],15), node(22,[],6));
  const take = guestCpuSampler(data, symbols, first, last);
  const {estimatedMs} = summarizeCpu([{cpuProfile:take(first, first, last)}]);
  assert.equal(estimatedMs.generated, .25);
  assert.equal(estimatedMs.joinBoundary, .5);
  assert.equal(estimatedMs.memory, .25);
  assert.equal(estimatedMs.dispatch, 0);
});

test('a field with no active sample keeps its measured CPU as unknown', () => {
  const take = guestCpuSampler(profile(), symbols, first, last);
  const cpuProfile = take(first, {ts:1100, tts:150}, {ts:1200, tts:170});
  assert.equal(cpuProfile.count, 0);
  const summary = summarizeCpu([{cpuProfile}]);
  assert.equal(summary.unsampledFields, 1);
  assert.equal(summary.estimatedMs.unknown, .02);
  assert.equal(summary.beforeEntryCpuMs, .05);
});

test('floating point helpers include work in nested functions', () => {
  const data = {...profile(), samples:[17,18], timeDeltas:[1000,200]};
  const take = guestCpuSampler(data, symbols, first, last);
  assert.equal(take(first, first, last).estimatedMs.floatingPoint, 1);
});

test('floating-point entries and leaves partition the same field-weighted CPU budget', () => {
  const data = {...profile(), samples:[17,18,20,21], timeDeltas:[1000,100,900,100]};
  data.nodes.find(n => n.id === 18).callFrame.functionName = 'wasm-function[11]';
  data.nodes.find(n => n.id === 17).children.push(20);
  data.nodes.push(node(20,[],12), node(21,[],13));
  data.nodes.find(n => n.id === 2).children.push(21);
  const next = {ts:2000, tts:900};
  const take = guestCpuSampler(data, symbols, first, last);
  const total = summarizeCpu([{cpuProfile:take(first, first, next)}, {cpuProfile:take(next, next, last)}]);
  assert.deepEqual(total.fpEntryMs, {FpOp:.9, Fma:.1});
  assert.deepEqual(total.fpLeafMs, {FpOp:.4, fmulsx:.4, libmFma:.1, Fma:.1});
  assert.equal(total.estimatedMs.floatingPoint, 1);
});

test('memory diagnostics partition existing memory leaves by visible helper and field CPU weight', () => {
  const names = parseGuestSymbols(map + `16:DolphinWeb_CachedInterpreterWriteU32
17:void PowerPC::MMU::WriteToHardware<(PowerPC::XCheckTLBFlag)2, false>(unsigned int, unsigned int, unsigned int)
18:GPFifo::GPFifoManager::UpdateGatherPipe()
19:PowerPC::MMU::Memcheck(unsigned int, unsigned long long, bool, unsigned long)
20:DolphinWeb_CachedInterpreterFastCheckGatherPipe
21:DolphinWeb_CachedInterpreterReadU16
22:DolphinWeb_CachedInterpreterReadPrivateName
23:TryFastRamWordLoadStore(Core::System&, PowerPC::PowerPCState&, UGeckoInstruction)
24:PowerPC::MMU::TranslateAddressResult PowerPC::MMU::TranslatePageAddress<0>()
`);
  const nodes = [
    node(1,[2,8,7,4,10]), node(2,[16,20,25,26,23]),
    node(16,[17,19,30]), node(17,[18]), node(18), node(19),
    // Another module reuses the WriteU32 index. A direct call back
    // into Memcheck from that module has no visible memory import.
    node(30,[31],16,'42'), node(31,[],19), node(20,[24]), node(24,[],18),
    node(25,[],17), node(26,[],22), node(23,[27]), node(27,[],24),
    node(8,[28]), node(28,[],17), node(7,[29]), node(29,[],17),
    node(4,[32]), node(32,[],17), node(10,[33]), node(33,[],17)
  ];
  const samples = [16,17,18,19,20,24,25,26, 18,30,31,27,28,29,32,33];
  const fields = [{ts:0,tts:0},{ts:8500,tts:2000},{ts:16500,tts:6000},{ts:17000,tts:6300}];
  const data = {nodes, samples, startTime:0, endTime:17000, timeDeltas:samples.map(() => 1000)};
  function capture(options) {
    const take = guestCpuSampler(data, names, fields[0], fields.at(-1), '40', new Map(), options);
    return fields.slice(1).map((end,i) => ({cpuProfile:take(fields[i],fields[i],end)}));
  }
  const original = capture(), rows = capture({memoryHelpers:true});
  assert.deepEqual(capture({memoryHelpers:false}), original);
  const {memoryHelpers, controlParts, ...rest} = summarizeCpu(rows);
  for (const group of Object.values(controlParts))
    for (const cell of Object.values(group)) assert.deepEqual(cell,{samples:0,ms:0});
  assert.deepEqual(rest, summarizeCpu(original));
  assert.equal(rest.estimatedMs.memory, 3.5);
  assert.deepEqual(memoryHelpers, [
    {entry:'WriteU32', leaf:'WriteU32', samples:1, ms:.25},
    {entry:'WriteU32', leaf:'mmuWriteHardware', samples:1, ms:.25},
    {entry:'WriteU32', leaf:'gatherUpdate', samples:2, ms:.75},
    {entry:'WriteU32', leaf:'mmuMemcheck', samples:1, ms:.25},
    {entry:'FastCheckGatherPipe', leaf:'FastCheckGatherPipe', samples:1, ms:.25},
    {entry:'FastCheckGatherPipe', leaf:'gatherUpdate', samples:1, ms:.25},
    {entry:'unattributed', leaf:'mmuWriteHardware', samples:1, ms:.25},
    {entry:'unattributed', leaf:'other', samples:1, ms:.25},
    {entry:'unattributed', leaf:'mmuMemcheck', samples:1, ms:.5},
    {entry:'TryFastRamWordLoadStore', leaf:'mmuTranslate', samples:1, ms:.5}
  ]);
  for (const group of ['timing','jit','lookup','floatingPoint'])
    assert.equal(rest.estimatedMs[group], .5);
  assert.deepEqual(summarizeCpu([rows[2]]).memoryHelpers, []);
  assert.doesNotMatch(JSON.stringify({rows,memoryHelpers}), /PrivateName|wasm-function|scriptId|PowerPC::/);
  assert.throws(() => capture({memoryHelpers:1}), /option/);
  assert.throws(() => summarizeCpu([rows[0],original[1]]), /Mixed/);
  rows[0].cpuProfile.detail.pop();
  assert.throws(() => summarizeCpu(rows), /Incomplete memory/);
});

test('machine control parts count exclusive leaves using the CPU weight of each field', () => {
  const names = parseGuestSymbols(map + `16:DolphinWeb_RegionChainHelper
17:(anonymous namespace)::RegionChainNext(int)
18:(anonymous namespace)::RegionChainSlow(PowerPC::PowerPCState const&, unsigned int)
19:(anonymous namespace)::FindRegionIndex(unsigned int)
20:(anonymous namespace)::FindRegionIndexSlow(unsigned int)
21:(anonymous namespace)::TryRunRegion(PowerPC::PowerPCState&)
22:(anonymous namespace)::RunVerifiedRegion(PowerPC::PowerPCState&)
`);
  const region = (id,part,...children) => ({id,children,
    callFrame:{functionName:'r00000004_'+part,scriptId:'42'}});
  const nodes = [
    node(1,[2,8,7,4,10]), node(2,[16,28]),
    node(16,[17]),node(17,[18]),node(18,[19]),node(19,[20]),node(20,[21]),node(21,[22]),node(22,[23]),
    region(23,'dispatch',24),region(24,'inner',25),region(25,'exit',26),region(26,'f00000008'),
    // Generated code reuses a core index. Scope precedence must also hold
    // for both generated controls and core helpers under inclusive buckets.
    node(28,[],16,'42'),node(8,[30]),node(30,[],16),node(7,[31]),region(31,'dispatch'),
    node(4,[32]),node(32,[],19),node(10,[33]),region(33,'exit')
  ];
  const samples = [16,17,18,19,21,23,24,25, 16,19,20,22,23,25,26,28,30,31,32,33];
  const fields = [{ts:0,tts:0},{ts:8500,tts:2000},{ts:20500,tts:8000},{ts:21000,tts:8300}];
  const data = {nodes,samples,startTime:0,endTime:21000,timeDeltas:samples.map(() => 1000)};
  function capture(options) {
    const take = guestCpuSampler(data,names,fields[0],fields.at(-1),'40',undefined,options);
    return fields.slice(1).map((end,i) => ({cpuProfile:take(fields[i],fields[i],end)}));
  }
  const rows = capture({memoryHelpers:true});
  const {controlParts,memoryHelpers,...rest} = summarizeCpu(rows);
  assert.deepEqual(rest,summarizeCpu(capture()));
  assert.deepEqual(memoryHelpers,[]);
  assert.deepEqual(controlParts,{
    regionControl:{dispatch:{samples:2,ms:.75},inner:{samples:1,ms:.25},exit:{samples:2,ms:.75}},
    chain:{helper:{samples:2,ms:.75},next:{samples:1,ms:.25},slow:{samples:1,ms:.25},
      lookup:{samples:3,ms:1.25},runner:{samples:2,ms:.75}}
  });
  for (const row of rows) {
    const part = summarizeCpu([row]);
    for (const [key,cells] of Object.entries(part.controlParts))
      assert.equal(Object.values(cells).reduce((n,c) => n+c.ms,0),part.estimatedMs[key]);
  }
  assert.equal(rest.estimatedMs.fragment,.5);
  assert.equal(rest.estimatedMs.generated,.5);
  for (const key of ['timing','lookup','jit','floatingPoint']) assert.equal(rest.estimatedMs[key],.5);
  assert.doesNotMatch(JSON.stringify({rows,controlParts}),/r00000004|scriptId|wasm-function|RegionChain/);

  const legacy = structuredClone(rows);
  for (const row of legacy) delete row.cpuProfile.controlCounts;
  assert.deepEqual(summarizeCpu(legacy),{...rest,memoryHelpers});
  assert.throws(() => summarizeCpu([rows[0],legacy[1]]),/Mixed control/);
  for (const change of [
    c => delete c.inner, c => c.helper++, c => c.next = -1, c => c.exit = .5,
    c => c.constructor = 1, c => c.unrecognized = 1
  ]) {
    const row = structuredClone(rows[0]);
    change(row.cpuProfile.controlCounts);
    assert.throws(() => summarizeCpu([row]),/control/);
  }
});

test('memory import labels preserve integer widths and scalar operations', () => {
  const labels = ['ReadU8','ReadU16','ReadU32','WriteU8','WriteU16','WriteU32','Lfs','Lfd','Stfs'];
  const samples = labels.map((_,i) => 16 + i);
  const names = parseGuestSymbols(map + labels.map((label,i) =>
    samples[i] + ':DolphinWeb_CachedInterpreter' + label).join('\n'));
  const nodes = [node(1,[2]),node(2,samples),...samples.map(id => node(id))];
  const data = {nodes, samples, startTime:900, endTime:3000, timeDeltas:samples.map(() => 100)};
  const take = guestCpuSampler(data, names, first, last, '40', undefined, {memoryHelpers:true});
  const total = summarizeCpu([{cpuProfile:take(first,first,last)}]);
  assert.deepEqual(total.memoryHelpers,
    labels.map(entry => ({entry,leaf:entry,samples:1,ms:1 / labels.length})));
});

test('generated function rankings distinguish modules without disclosing script IDs', () => {
  const data = {...profile(), samples:[10,10,11,20], timeDeltas:[1000,100,100,100]};
  data.nodes.find(n => n.id === 2).children.push(20);
  data.nodes.push(node(20,[],10,'41'));
  const take = guestCpuSampler(data, symbols, first, last);
  const total = summarizeCpu([{cpuProfile:take(first, first, last)}]);
  assert.deepEqual(total.generated, {functions:3, top1Ms:.5, top10Ms:1, top100Ms:1});
  assert.doesNotMatch(JSON.stringify(total), /wasm-function/);
  assert.deepEqual(total.fpEntryMs, {});
  assert.equal(total.estimatedMs.generated, 1);
});

test('rejects stale symbols, ambiguous guest modules and incomplete samples', () => {
  assert.throws(() => guestCpuSampler(profile(), symbols, first, last, '41'), /guest execution loop/);
  for (const text of ['', '1:Only()', map + '1:Repeated()', map + 'bad'])
    assert.throws(() => parseGuestSymbols(text), /symbol/);
  for (const corrupt of [
    p => {p.startTime = 1001;}, p => {p.endTime = 2999;}, p => p.timeDeltas.pop(),
    p => {p.timeDeltas[0] = NaN;}, p => {p.samples[3] = 400;},
    p => p.nodes[1].children.push(555), p => p.nodes[1].children.push(8),
    p => p.nodes[0].children.pop(), p => p.nodes.push(node(20,[20])),
    p => {p.nodes[1].callFrame.scriptId = '18';},
    p => p.nodes.push(node(2)), p => p.samples.fill(15),
    p => {
      p.nodes[15].children.push(20);
      p.nodes.push(node(20,[21],1,'44'), node(21,[],2,'44'));
    }
  ]) {
    const data = profile();
    corrupt(data);
    assert.throws(() => guestCpuSampler(data, symbols, first, last), /CPU|guest/);
  }
});
