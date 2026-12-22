// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {launchAlertStage,openRomd,switchPlan,watchRestore} from './session.mjs';

test('portal alerts distinguish incomplete manifests without exposing private text',() => {
  const detail = ' Disc: private.rvz?grant=sensitive';
  assert.equal(launchAlertStage('ROMD cannot deliver this disc. Ask your administrator.'+detail),
    'disc delivery unavailable');
  assert.equal(launchAlertStage('This release needs a complete, supported single-disc launch target.'+detail),
    'incomplete disc launch manifest');
  assert.equal(launchAlertStage('Choose one complete disc image or a single CUE with its BIN tracks.'+detail),
    'disc layout');
  assert.equal(launchAlertStage(detail),'portal launch alert');
});

test('title switching requires two distinct explicit selections and returns to the first',() => {
  for (const id of [undefined,null,'','a','../b','a/b']) assert.throws(() => switchPlan('a',id));
  assert.deepEqual(switchPlan('a','b'),[
    {titleId:'a',action:'save'},{titleId:'b',action:'save'},{titleId:'a',action:'resume'}
  ]);
});

const origin = 'http://localhost:31000';
const fingerprint = 'a'.repeat(64);
const email = 'demo-'+fingerprint.slice(0,12)+'@localhost';

// Synthetic receipts only. Never discover the developer's real worktrees.
async function checkout(t) {
  const root = await mkdtemp(join(tmpdir(),'romd-session-'));
  t.after(() => rm(root,{recursive:true,force:true}));
  const state = join(root,'.demo','state',fingerprint);
  await mkdir(state,{recursive:true});
  await mkdir(join(root,'.data','dev'),{recursive:true});
  await mkdir(join(root,'scripts','dev'),{recursive:true});
  const session = {mode:'source',state:'ready',checkout:root,
    urls:{consumer_web:origin,consumer_api:'http://localhost:31001',player:'http://localhost:31002'}};
  const writeSession = value => writeFile(join(root,'.data','dev','session.json'),JSON.stringify(value));
  const put = (name,value) => writeFile(join(state,name+'.json'),JSON.stringify(value));
  await writeSession(session);
  await put('state',{fingerprint,status:'ready',instanceId:'loopback',ownedTitles:1,consumerEmail:email});
  await put('manifest',{fingerprint,entries:[{system:'gc',present:true,bios:false}]});
  await put('verification',{expectedConsumerTitleIds:['test'],consumerTitleIds:['test']});
  await writeFile(join(root,'scripts','dev','demo.py'),"PASSWORD = 'synthetic-only'\n");
  return {root,writeSession,session,put};
}

test('unready or external host, mismatched title and unrelated fixture refuse before sign-in',async t => {
  const {root,writeSession,session,put} = await checkout(t);
  const refused = options => assert.rejects(openRomd({}, {root,...options}),
    {message:'ROMD qualification failed at fixture validation'});
  await refused({titleId:'other'});
  await refused({fingerprint:'b'.repeat(64)});
  await writeSession({...session,state:'stopped'});
  await refused();
  await writeSession({...session,urls:{...session.urls,consumer_web:'https://outside.invalid'}});
  await refused();
  await writeSession(session);
  await put('verification',{expectedConsumerTitleIds:['test'],consumerTitleIds:['other']});
  await refused();
});

test('a separate verified demo requires an explicit title and canonical directory',async t => {
  const {root} = await checkout(t);
  const demoRoot = join(root,'.demo');
  for (const options of [{demoRoot},{demoRoot,titleId:'wrong'},{demoRoot:demoRoot+'/.',titleId:'test'}])
    await assert.rejects(openRomd({},{root,...options}),/fixture validation/);
  await assert.rejects(openRomd({},{root,demoRoot,titleId:'test'}),/local consumer sign-in/);
});

test('only the matching local UI gets the demo input, browser exceptions remain private',async t => {
  const {root} = await checkout(t);
  let identity = 'other', redirect = 'https://outside.invalid/connect/login', url;
  const filled = [];
  const account = {or:() => ({waitFor:() => {}}),isVisible:() => false};
  const form = {
    isVisible:() => true,
    getByLabel:() => ({fill:value => filled.push(value)}),
    getByRole:() => ({click:() => { throw Error(filled.join(' ')); }})
  };
  const page = {
    request:{get:() => ({status:() => 200,json:() => ({instanceId:identity})})},
    on() {},off() {},url:() => url,goto:path => { url = path; },
    getByRole:(_, {name}) => name === 'Account' ? account : {click:() => { url = redirect; }},
    locator:() => form
  };
  const attempt = () => assert.rejects(openRomd(page,{root}),
    {message:'ROMD qualification failed at local consumer sign-in'});
  await attempt();
  assert.equal(url,undefined);
  identity = 'loopback';
  await attempt();
  assert.deepEqual(filled,[]);
  redirect = origin+'/connect/login';
  await attempt();
  assert.deepEqual(filled,[email,'synthetic-only']);
});

function player() {
  const stats = {active:true,epoch:4,appliedEpoch:4};
  const resetEvents = new EventTarget();
  const listener = {value:1};
  const emulator = {paused:true,Module:{
    presentation:{stats,resetEvents},AL:{currentCtx:{gain:{gain:listener}}}
  }};
  return {emulator,stats,listener,notify:() => resetEvents.dispatchEvent(new Event('change')),
    watch:() => watchRestore({EJS_emulator:emulator})};
}

test('pause and listener silence are observed at the actual worker acknowledgement',() => {
  const p = player();
  const finish = p.watch();
  ++p.stats.epoch;
  p.listener.value = 0;
  p.notify();
  ++p.stats.appliedEpoch;
  p.notify();
  p.listener.value = 1;
  p.emulator.paused = false;
  assert.deepEqual(finish(),{epoch:5,appliedEpoch:5,pausedAtAck:true,silentAtAck:true});
  assert.throws(p.watch);
});

test('missing, superseded, or retired acknowledgement cannot verify a restore',() => {
  for (const scenario of ['missing','superseded','retired']) {
    const p = player();
    const finish = p.watch();
    ++p.stats.epoch;
    p.notify();
    if (scenario !== 'missing') {
      ++p.stats.appliedEpoch;
      p.notify();
    }
    if (scenario === 'superseded') ++p.stats.epoch;
    if (scenario === 'retired') p.stats.active = false;
    assert.equal(finish(),undefined);
  }
});
