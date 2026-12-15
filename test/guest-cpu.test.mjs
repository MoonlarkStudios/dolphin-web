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
`;
const symbols = parseGuestSymbols(map);
const first = {pid:2, tid:3, ts:1000, tts:100};
const last = {pid:2, tid:3, ts:3000, tts:1100};
const node = (id, parent, index = id, scriptId = 40) => ({
  id, parent, callFrame:{functionName:'wasm-function[' + index + ']', scriptId, codeType:'wasm'}
});

function profile() {
  const nodes = [node(1), node(2,1), node(3,2), node(4,2), node(5,2), node(6,3), node(7,2),
    node(8,1), node(9,1), node(10,3,2,41), node(11,2,2,42), node(12,7,9), node(13,8,6),
    node(14,4,9), {id:15, callFrame:{codeType:'other', functionName:'(program)'}}];
  const header = {pid:2, tid:3, id:'a', name:'Profile', ts:0, args:{data:{startTime:0}}};
  const chunk = (ts, ids, deltas, nodes) => ({pid:2, tid:77, id:'a', name:'ProfileChunk', ts,
    args:{data:{cpuProfile:{nodes, samples:ids}, timeDeltas:deltas}}});
  // Chunks can arrive in reverse order, on a separate thread. The profile
  // ID can also be reused in another process.
  return [header, chunk(3100, [3,10,11,12,13,14,5,6,9,15,2], [600,-100,200,100,100,100,100,100,100,100,100]),
    chunk(1500, [3,2,2], [500,500,500], nodes),
    {...header, pid:4}, {...chunk(2000, [999], [2000]), pid:4},
    {...chunk(2500, [999], [2500]), id:'b'}];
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
  assert.deepEqual(b.estimatedMs, {generated:.1, runner:.05, dispatch:0, lookup:.05, interpreter:.05,
    memory:.05, jit:.05, timing:.05, other:.05, unknown:.05});
  const total = summarizeCpu([a,b].map(cpuProfile => ({cpuProfile})));
  assert.equal(total.samples, 11);
  assert.equal(total.unsampledFields, 0);
  const estimated = Object.values(total.estimatedMs).reduce((a,b) => a + b, 0);
  assert.ok(Math.abs(total.beforeEntryCpuMs + estimated - 1) < 1e-9);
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

test('rejects stale symbols, ambiguous thread profiles and incomplete samples', () => {
  for (const text of ['', '1:Only()', map + '1:Repeated()', map + 'bad'])
    assert.throws(() => parseGuestSymbols(text), /symbol/);
  for (const corrupt of [
    e => e.shift(), e => e.push(e[0]), e => {e[0].args.data.startTime = 1001;},
    e => {e[1].id = 'wrong profile';}, e => e[1].args.data.timeDeltas.pop(),
    e => {e[1].args.data.timeDeltas[0] = NaN;}, e => {e[1].args.data.cpuProfile.samples[3] = 400;},
    e => {e[2].args.data.cpuProfile.nodes[1].parent = 555;},
    e => {e[2].args.data.cpuProfile.nodes[1].callFrame.scriptId = 18;},
    e => e[2].args.data.cpuProfile.nodes.push(node(2,1)),
    e => e.slice(1,3).forEach(c => c.args.data.cpuProfile.samples.fill(15)),
    e => e[2].args.data.cpuProfile.nodes.push(node(16,undefined,1,44), node(17,16,2,44))
  ]) {
    const events = profile();
    corrupt(events);
    assert.throws(() => guestCpuSampler(events, symbols, first, last), /CPU|guest/);
  }
});
