import {EventEmitter} from 'node:events';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {beginGuestCpu} from './guest-worker.mjs';

const symbols = new Map([[27,'CachedInterpreter::Run()'], [31,'CachedInterpreter::ExecuteOneBlock(bool)']]);
const page = {url:'http://127.0.0.1:3800/player', browserContextId:'ctx'};
const pageSession = {async send(method) {
  assert.equal(method, 'Target.getTargetInfo');
  return {targetInfo:page};
}};

function harness(active = ['guest'], failure, linked = true) {
  const blob = 'blob:http://127.0.0.1:3800/id';
  const entry = 'http://127.0.0.1:3800/player/cores/dolphin/dolphin-core-upstream.js';
  const worker = {type:'worker', title:'em-pthread', browserContextId:'ctx', url:linked ? blob : entry};
  const targetInfos = [{targetId:'guest'}, {targetId:'idle'}, {targetId:'other', browserContextId:'another'},
    {targetId:'wrongPlayer', url:linked ? entry : blob}, {targetId:'suffix', url:entry + '.other'},
    {targetId:'external', url:'blob:http://127.0.0.1:38001/id'}, {targetId:'host', title:'player'}]
    .map(t => ({...worker, ...t}));
  const cdp = new EventEmitter();
  const starts = [], attached = new Set();
  let detached = false;
  cdp.detach = () => { detached = true; };
  cdp.send = async (method, {targetId, sessionId, message} = {}) => {
    if (method === 'Target.getTargets') return {targetInfos};
    if (method === 'Target.attachToTarget') {
      assert.ok(['guest','idle'].includes(targetId));
      attached.add(targetId);
      return {sessionId:targetId};
    }
    if (method === 'Target.detachFromTarget') return attached.delete(sessionId);
    assert.equal(method, 'Target.sendMessageToTarget');
    assert.ok(attached.has(sessionId));
    const command = JSON.parse(message);
    const {id} = command;
    if (failure === 'detach') return cdp.emit('Target.detachedFromTarget', {sessionId});
    if (command.method === 'Profiler.setSamplingInterval') assert.equal(command.params.interval, 1000);
    if (command.method === 'Profiler.start') starts.push(sessionId);
    // Reusing an index in a generated module is insufficient to match a loop.
    const nodes = [{id:1, children:[2], callFrame:{functionName:'wasm-function[27]', scriptId:'4'}},
      {id:2, callFrame:{functionName:'wasm-function[31]', scriptId:active.includes(sessionId) ? '4' : '5'}}];
    const result = command.method === 'Profiler.stop' ? {profile:{nodes}} : {};
    const reply = failure ? {id, error:{message:failure}} : {id, result};
    const event = 'Target.receivedMessageFromTarget';
    cdp.emit(event, {sessionId:'wrong', message:JSON.stringify({id, error:{message:'crossed sessions'}})});
    cdp.emit(event, {sessionId, message:JSON.stringify(reply)});
  };
  return {starts, attached, detached:() => detached,
    begin:() => beginGuestCpu({newBrowserCDPSession:async () => cdp}, pageSession, symbols, {linked})};
}

for (const linked of [false, true]) {
  const player = linked ? 'linked' : 'standalone';
  test(player + ' sampling holds only the matching guest worker through replay', async () => {
    const run = harness(['guest'], undefined, linked);
    const finish = await run.begin();
    assert.deepEqual(run.starts, ['guest','idle','guest']);
    assert.deepEqual([...run.attached], ['guest']);
    const data = await finish();
    assert.equal(data.symbols, symbols);
    assert.equal(data.scriptId, '4');
    assert.equal(data.profile.nodes.length, 2);
    assert.equal(run.attached.size, 0);
    assert.ok(run.detached());
  });
}

test('worker selection rejects missing or ambiguous loops, command errors and disconnects', async () => {
  await Promise.all([[[], undefined, /one active/], [['guest','idle'], undefined, /one active/],
    [[], 'unavailable', /unavailable/], [[], 'detach', /worker detached/]].map(async ([active, failure, error]) => {
    const run = harness(active, failure);
    await assert.rejects(run.begin, error);
    assert.ok(run.detached());
  }));
});
