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

const urls = new Map([
  ['emulatorjs-worker', 'blob:http://127.0.0.1:3800/id'],
  ['webgpu', 'http://127.0.0.1:3800/player/cores/dolphin/dolphin-core-upstream.js'],
  ['direct', 'http://127.0.0.1:3800/player/engine.js']
]);
function harness(active = ['guest'], failure, target = 'emulatorjs-worker', isolated = false) {
  const worker = {type:'worker', title:'em-pthread', browserContextId:'ctx',
    url:isolated ? 'blob:http://localhost:4020/id' : urls.get(target)};
  const session = isolated ? {send:async () => ({targetInfo:{...page,url:'http://localhost:4010/play'}})} :
    pageSession;
  const targetInfos = [{targetId:'guest'}, {targetId:'idle'}, {targetId:'other', browserContextId:'another'},
    ...[...urls].filter(([name]) => name !== target).map(([targetId, url]) => ({targetId, url})),
    {targetId:'suffix', url:urls.get('direct') + '.other'}, {targetId:'query', url:urls.get('webgpu') + '?other'},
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
    begin:origin => beginGuestCpu({newBrowserCDPSession:async () => cdp}, session, symbols, target,origin)};
}

test('an isolated player selects only its own loopback port and context',async () => {
  const run = harness(['guest'],undefined,'emulatorjs-worker',true);
  for (const invalid of ['http://localhost:4010','http://localhost:4020/path','http://example.org:4020',
    'http://localhost:23','file:///private']) await assert.rejects(run.begin(invalid),/isolated/);
  assert.deepEqual(run.starts,[]);
  const finish = await run.begin('http://localhost:4020');
  assert.deepEqual(run.starts,['guest','idle','guest']);
  await finish();
  assert.ok(run.detached());
});

for (const player of urls.keys()) {
  test(player + ' sampling holds only the matching guest worker through replay', async () => {
    const run = harness(['guest'], undefined, player);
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

test('an unknown CPU target cannot default to another player', async () => {
  const run = harness(['guest'], undefined, 'unknown');
  await assert.rejects(run.begin, /Unsupported guest CPU target/);
  assert.deepEqual(run.starts, []);
});

test('worker selection rejects missing or ambiguous loops, command errors and disconnects', async () => {
  await Promise.all([[[], undefined, /one active/], [['guest','idle'], undefined, /one active/],
    [[], 'unavailable', /unavailable/], [[], 'detach', /worker detached/]].map(async ([active, failure, error]) => {
    const run = harness(active, failure);
    await assert.rejects(run.begin, error);
    assert.ok(run.detached());
  }));
});
