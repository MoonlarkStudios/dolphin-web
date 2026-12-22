// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {test} from 'node:test';
import {startPictureProfile} from './qualification/romd/picture-profile.mjs';

const symbols = new Map([[2,'CachedInterpreter::Run()'],[5,'CachedInterpreter::ExecuteOneBlock(bool)']]);
const portal = 'http://localhost:4100', player = 'http://localhost:4200';

function harness({shared = false,origin = player,target = player,contextId = 'ctx',fail,
  startTime = 1500000,endTime = 5500000,times = [1,2,3.000001,4,5,6]} = {}) {
  const events = [], attached = [];
  const nodes = [{id:1,children:[2],callFrame:{functionName:'wasm-function[2]',scriptId:'guest'}},
    {id:2,callFrame:{functionName:'wasm-function[5]',scriptId:'guest'}}];
  const worker = new EventEmitter();
  const candidate = {type:'worker',title:'em-pthread',browserContextId:'ctx',
    url:'blob:'+player+'/id',targetId:'wanted'};
  let profiles = 0;
  worker.detach = async () => events.push('browser detach');
  worker.send = async (method,{sessionId,targetId,message} = {}) => {
    if (method === 'Target.getTargets') return {targetInfos:[candidate,
      {...candidate,targetId:'foreign',browserContextId:'other'},
      {...candidate,targetId:'portal',url:'blob:'+portal+'/session'},
      {...candidate,targetId:'suffix',url:'blob:'+player+'1/session'}]};
    if (method === 'Target.attachToTarget') {
      attached.push(targetId);
      return {sessionId:targetId};
    }
    if (method === 'Target.detachFromTarget') return events.push('worker detach');
    assert.equal(method,'Target.sendMessageToTarget');
    const cmd = JSON.parse(message);
    let result = {};
    if (cmd.method === 'Profiler.stop') {
      events.push('stop');
      if (++profiles === 2 && fail === 'stop') throw Error('private content');
      result = {profile:{nodes,startTime,endTime}};
    }
    worker.emit('Target.receivedMessageFromTarget',{sessionId,message:JSON.stringify({id:cmd.id,result})});
  };
  const session = {
    async detach() { events.push('clock detach'); },
    async send(method,options) {
      if (method === 'Performance.enable') {
        events.push(options.timeDomain);
        return;
      }
      if (method === 'Target.getTargetInfo')
        return {targetInfo:{browserContextId:contextId,url:target+'/private'}};
      assert.equal(method,'Performance.getMetrics');
      return {metrics:[{name:'ThreadTime',value:1234},{name:'Timestamp',value:times.shift()}]};
    }
  };
  const browser = {newBrowserCDPSession:async () => worker};
  const context = {browser:() => browser,async newCDPSession(owner) {
    events.push(owner === frame ? 'frame' : 'page');
    if (shared && owner === frame) throw Error('This frame does not have a separate CDP session');
    return session;
  }};
  const page = {context:() => context,mainFrame:() => ({})};
  const frame = {page:() => page,url:() => origin+'/private',isDetached:() => false};
  return {events,attached,frame,begin:() => startPictureProfile(browser,frame,symbols)};
}

test('uses player blobs from the current context even when the CDP target is the portal',async () => {
  await Promise.all([{},{target:portal},{shared:true,target:portal}].map(async options => {
    const h = harness(options);
    const p = await h.begin();
    assert.deepEqual(h.attached,['wanted']);
    assert.equal(await p.clock(),3000001);
    assert.equal(await p.clock(),4000000);
    const result = await p.finish();
    assert.equal(result.scriptId,'guest');
    assert.equal(result.symbols,symbols);
    assert.equal(result.profile.startTime,1500000);
    await p.stop();
    await p.stop();
    await assert.rejects(p.clock(),/closed/);
    await assert.rejects(p.finish(),/closed/);
    assert.deepEqual(h.events,['frame',...(options.shared ? ['page'] : []),'timeTicks',
      'stop','stop','worker detach','browser detach','clock detach']);
  }));
});

test('rejects foreign origins, missing context and detached frames without attaching',async () => {
  for (const options of [{target:'https://other.invalid'},{origin:'https://other.invalid'},
    {contextId:''},{contextId:'no-player-here'}]) {
    const h = harness(options);
    await assert.rejects(h.begin(),/picture profile worker$/);
    assert.deepEqual(h.attached,[]);
    assert.equal(h.events.at(-1),'clock detach');
  }
  const h = harness();
  h.frame.isDetached = () => true;
  await assert.rejects(h.begin(),/picture profile frame$/);
  assert.deepEqual(h.events,[]);
});

test('rejects mismatched clock domains and failed stops without retaining a session',async () => {
  const cases = [{startTime:999999},{startTime:2000001},{endTime:4999999},{endTime:6000001},
    {endTime:NaN},{fail:'stop'}];
  await Promise.all(cases.map(async options => {
    const h = harness(options);
    const p = await h.begin();
    await p.clock();
    await p.clock();
    await assert.rejects(p.finish(),options.fail ? /picture profile worker$/ : /clock alignment$/);
    await p.stop();
    assert.equal(h.events.filter(e => e === 'stop').length,2);
    assert.deepEqual(h.events.slice(-2),['browser detach','clock detach']);
  }));
});

test('releases the worker on setup failure, cancellation or observer clock loss',async () => {
  await Promise.all(['setup','cancel','clock'].map(async mode => {
    const h = harness({times:mode === 'setup' ? [2,1] : [1,2,NaN]});
    if (mode === 'setup') await assert.rejects(h.begin(),/picture profile clock$/);
    else {
      const p = await h.begin();
      if (mode === 'clock') await assert.rejects(p.finish(),/picture profile clock$/);
      await Promise.all([p.stop(),p.stop()]);
      await assert.rejects(p.finish(),/closed/);
    }
    assert.deepEqual(h.events.slice(-4),['stop','worker detach','browser detach','clock detach']);
    assert.equal(h.events.filter(e => e === 'stop').length,2);
  }));
});
