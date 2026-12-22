// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {launchTraffic,verifyDelivery} from './traffic.mjs';
import {checkNes,launchAlertStage,openRomd,switchPlan,watchRestore} from './session.mjs';

test('launch counters distinguish grants and transfers without retaining identifying data',() => {
  const origins = {consumer_web:'http://localhost:2000',consumer_api:'http://localhost:2001'};
  const {observe,counts} = launchTraffic(origins);
  const grant = '/api/releases/private/manifest?query=secret';
  const delivery = '/delivery/content/secret';
  observe(new URL('http://localhost:2002'+grant),'POST');
  observe(new URL(origins.consumer_web+grant),'GET');
  observe(new URL(origins.consumer_api+delivery),'OPTIONS');
  observe(new URL(origins.consumer_web+grant),'POST');
  assert.deepEqual(counts(),{manifests:1,transfers:0});
  observe(new URL(origins.consumer_api+delivery),'GET');
  assert.deepEqual(counts(),{manifests:1,transfers:1});
  assert.deepEqual(launchTraffic(origins).counts(),{manifests:0,transfers:0});
});

test('only the warm cache visit skips a transfer, and every visit requires a fresh grant',() => {
  for (const phase of ['cold','warm','cleared']) {
    const transfers = phase === 'warm' ? 0 : 1;
    verifyDelivery(phase,{manifests:1,transfers});
    for (const manifests of [0,2]) assert.throws(() => verifyDelivery(phase,{manifests,transfers}));
    for (const wrong of [1-transfers,2])
      assert.throws(() => verifyDelivery(phase,{manifests:1,transfers:wrong}));
  }
  assert.throws(() => verifyDelivery('unknown',{manifests:1,transfers:1}));
});

test('portal alerts distinguish incomplete manifests without exposing private text',() => {
  const detail = ' Disc: private.rvz?grant=sensitive';
  assert.equal(launchAlertStage('ROMD cannot deliver this disc. Ask your administrator.'+detail),
    'disc delivery unavailable');
  assert.equal(launchAlertStage('This release needs a complete, supported single-disc launch target.'+detail),
    'incomplete disc launch manifest');
  assert.equal(launchAlertStage('Choose one complete disc image or a single CUE with its BIN tracks.'+detail),
    'disc layout');
  assert.equal(launchAlertStage('Preparing your game timed out. Check your connection and try again.'+detail),
    'playback metadata timeout');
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
const handoff = '[data-testid="player-stage"] iframe[data-ready="true"]';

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

// Exercise the normal wrapper with synthetic locators. No browser, media,
// real credentials or active developer session are required.
function sessionPage(stop) {
  const calls = [];
  const act = target => {
    calls.push(target);
    if (target === stop) {
      const error = Error('private.rvz?grant=never-report');
      error.name = 'TimeoutError';
      throw error;
    }
  };
  const byRole = (_, {name}) => locator(name);
  const locator = name => ({
    locator,getByRole:byRole,or() { return this; },first() { return this; },
    click:() => act(name),isVisible:() => name === 'Account' || name === 'Paused' ||
      (stop === 'refused' && name === '[data-testid="player-launch"] [role="alert"]'),
    innerText:() => 'ROMD cannot deliver this disc. private.rvz?grant=never-report',
    waitFor:() => act(name),getAttribute:() => 'false',
    elementHandle:() => ({contentFrame:() => frame})
  });
  const frame = {
    getByRole:byRole,locator,url:() => 'http://localhost:31002/',isDetached:() => true,
    waitForFunction:() => {},
    evaluateHandle:() => ({
      evaluate:() => {
        if (stop === 'Load') throw Error('secondary observer failure');
        return {epoch:5,pausedAtAck:true,silentAtAck:true,armedToAckMs:30};
      },
      dispose:() => act('disposed')
    })
  };
  let observe, url;
  const page = {
    request:{get:() => ({status:() => 200,json:() => ({instanceId:'loopback'})})},
    getByRole:byRole,locator,url:() => url,
    evaluate:() => act('portal probe'),
    on(_,listener) { observe = listener; },off() { observe = undefined; },
    goto(path) {
      url = path;
      observe?.({url:() => origin+'/api/me',status:() => 200,json:() => ({email,roles:['User']})});
    },
    waitForResponse:() => ({status:() => 200,json:() => ({id:'test',system:{key:'gc'}})}),
    waitForURL:() => {}
  };
  return {page,calls};
}

test('NES control requires separate receipts, both playing states and only the expected core',async t => {
  const {root,put} = await checkout(t);
  const entry = 'http://localhost:31002/';
  await assert.rejects(checkNes(sessionPage().page,{root},entry),/fixture validation/);
  await put('manifest',{fingerprint,entries:[{system:'nes',present:true,bios:false}]});
  await assert.rejects(openRomd({}, {root}),/fixture validation/);
  await assert.rejects(checkNes(sessionPage().page,{root},entry),/NES selection/);
  for (const scenario of ['normal','missing','wrong origin','dolphin','wrong entry']) {
    const {page,calls} = sessionPage();
    const listeners = new Map();
    page.on = (type,listener) => {
      if (!listeners.has(type)) listeners.set(type,new Set());
      listeners.get(type).add(listener);
    };
    page.off = (type,listener) => listeners.get(type).delete(listener);
    const goto = page.goto;
    page.goto = url => {
      goto(url);
      if (url === origin+'/login') {
        for (const send of listeners.get('response'))
          send({url:() => origin+'/api/me',status:() => 200,json:() => ({email,roles:['User']})});
      }
    };
    page.waitForResponse = () => ({status:() => 200,json:() => ({id:'test',system:{key:'nes'}})});
    page.waitForURL = () => {
      if (scenario === 'dolphin')
        for (const send of listeners.get('request')) send({url:() => entry+'dolphin/version/manifest.json'});
      const cdn = scenario === 'wrong origin' ? 'https://other.invalid' : 'https://cdn.emulatorjs.org';
      for (const send of listeners.get('response'))
        send({url:() => cdn+'/4.2.3/data/cores/fceumm-wasm.data',ok:() => scenario !== 'missing'});
    };
    const result = checkNes(page,{root},scenario === 'wrong entry' ? entry+'?old' : entry);
    if (scenario === 'normal') await result;
    else await assert.rejects(result,/NES player isolation/);
    assert.ok(calls.includes('body[data-playing="true"]'));
    assert.ok(calls.includes('[data-testid="player-launch"][data-playing="true"]'));
    for (const list of listeners.values()) assert.equal(list.size,0);
  }
});

test('a portal refusal fails the handoff without returning any alert content',async t => {
  const {root} = await checkout(t);
  const {page,calls} = sessionPage('refused');
  const timings = [];
  await assert.rejects(openRomd(page,{root,timings,recover:true}),
    {message:'ROMD qualification failed at disc delivery unavailable'});
  assert.equal(timings.at(-1).stage,'verified media handoff');
  assert.equal(timings.at(-1).outcome,'failed');
  assert.ok(!calls.includes('portal probe'));
  assert.doesNotMatch(JSON.stringify(timings),/private|grant|localhost|\.rvz/);
});

test('only a handoff timeout samples the current portal stage without exposing private details',async t => {
  const {root} = await checkout(t);
  const detail = 'private.rvz?grant=never-report';
  function portal(label,{ready,alert} = {}) {
    const launch = {querySelector(selector) {
      if (selector === '[role="alert"]') return alert && {textContent:detail};
      if (selector === 'iframe') return ready === undefined ? null :
        {title:detail,src:detail,hasAttribute:name => name === 'data-ready' && ready};
      if (selector === '.romd-loading-placeholder .romd-card-title') return {textContent:label};
      return {textContent:'Connecting to your player…'};
    }};
    return inspect => inspect({querySelector:name => name === '[data-testid="player-launch"]' && launch});
  }
  for (const [probe,expected] of [
    [portal('Connecting to your player…'),'connecting'],
    [portal('Preparing your game…'),'preparing'],
    [portal('Checking your game…'),'verifying'],
    [portal('Checking disc (1.3 GB)…'),'verifying'],
    [portal('Checking disc (998 MB) · file 2 of 3…'),'verifying'],
    [portal('Checking disc ('+detail+')…'),'unknown'],
    [portal('Downloading and checking disc (1.3 GB)…'),'verifying'],
    [portal('Downloading and checking disc (998 MB) · file 2 of 3…'),'verifying'],
    [portal('Preparing your game…',{ready:false}),'iframe not ready'],
    [portal('Preparing your game…',{ready:true}),'unknown'],
    [portal('Preparing your game…',{alert:true}),'unknown'],
    [portal('Downloading and checking disc ('+detail+')…'),'unknown'],
    [portal(detail),'unknown'],
    [inspect => inspect({querySelector:() => null}),'unknown'],
    [() => detail,'unknown'],
    [() => { throw Error(detail); },'unknown'],
    [() => new Promise(() => {}),'unknown']
  ]) {
    const {page} = sessionPage(handoff);
    const timings = [];
    let outcomeAtProbe;
    page.evaluate = inspect => {
      outcomeAtProbe = timings.at(-1)?.outcome;
      return probe(inspect);
    };
    await assert.rejects(openRomd(page,{root,timings}),{
      message:'ROMD qualification failed at verified media handoff timeout - '+expected
    });
    assert.equal(outcomeAtProbe,'timeout');
    assert.equal(timings.at(-1).stage,'verified media handoff');
    assert.equal(timings.at(-1).outcome,'timeout');
    assert.doesNotMatch(JSON.stringify(timings),/private|grant|localhost|\.rvz/);
  }
});

test('reload timing separates verified media, action click, Load, observer cleanup and Quit',async t => {
  const {root} = await checkout(t);
  for (const [stop,label] of [['[data-row="1"]','paused slot actions'],
    ['Load','paused slot load'],['Leave without saving','quit confirmation'],[null,null]]) {
    const {page,calls} = sessionPage(stop);
    const timings = [];
    const run = async () => {
      const session = await openRomd(page,{root,timings,recover:true});
      await session.restore();
      await session.quit({save:false});
    };
    if (stop) {
      await assert.rejects(run(),{message:'ROMD qualification failed at '+label});
      assert.equal(timings.find(row => row.outcome === 'timeout').stage,label);
    } else {
      await run();
      assert.ok(timings.every(row => row.outcome === 'passed'));
      assert.equal(timings.at(-1).stage,'quit frame detachment');
    }
    assert.ok(!calls.includes('portal probe'));
    assert.ok(timings.every(row => Number.isSafeInteger(row.ms) && row.ms >= 0));
    assert.doesNotMatch(JSON.stringify(timings),/private|grant|localhost|secondary|\.rvz|data-row/);
    if (label === 'paused slot actions') assert.ok(!calls.includes('Load'));
    if (stop === 'Load') {
      assert.ok(calls.includes('disposed'));
      assert.equal(timings.find(row => row.outcome === 'failed').stage,'restore observer result');
    }
  }
});

function player() {
  const stats = {active:true,epoch:4,appliedEpoch:4};
  const resetEvents = new EventTarget();
  const listener = {value:1};
  const emulator = {paused:true,Module:{
    presentation:{stats,resetEvents},AL:{currentCtx:{gain:{gain:listener}}}
  }};
  let now = 10;
  return {emulator,stats,listener,notify:() => resetEvents.dispatchEvent(new Event('change')),
    advance:ms => { now += ms; },
    watch:() => watchRestore({EJS_emulator:emulator,performance:{now:() => now}})};
}

test('pause and listener silence are observed at the actual worker acknowledgement',() => {
  const p = player();
  const finish = p.watch();
  ++p.stats.epoch;
  p.listener.value = 0;
  p.notify();
  ++p.stats.appliedEpoch;
  p.advance(13);
  p.notify();
  p.advance(2500);
  p.listener.value = 1;
  p.emulator.paused = false;
  assert.deepEqual(finish(),{epoch:5,appliedEpoch:5,pausedAtAck:true,silentAtAck:true,armedToAckMs:13});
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
