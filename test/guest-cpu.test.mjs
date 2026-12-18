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
  assert.deepEqual(b.estimatedMs, {generated:.1, runner:.05, dispatch:0, joinBoundary:0, lookup:.05, interpreter:.05,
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
