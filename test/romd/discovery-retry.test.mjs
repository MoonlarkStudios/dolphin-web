// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import test from 'node:test';
import {interruptDiscovery} from './discovery-retry.mjs';

const origin = 'http://localhost:10000';
const config = origin+'/player-config.json';

async function exercise({skip,early,duplicate,unreadable,ok = true,same = true} = {}) {
  let watch, intercept, listener, path = '/', aborted = 0, sent = 0, disposed = 0;
  const main = {};
  const request = {method:() => 'GET',url:() => config,frame:() => main};
  const issue = (r = request) => intercept({
    request:() => r,
    abort:() => { ++aborted; },continue:() => { ++sent; }
  });
  const page = {
    mainFrame:() => main,
    on:(_,fn) => { watch = fn; },off:(_,fn) => { assert.equal(fn,watch); watch = null; },
    route:(url,fn) => { assert.equal(url,config); intercept = fn; },
    unroute:(url,fn) => { assert.equal(url,config); assert.equal(fn,intercept); intercept = null; },
    url:() => 'http://localhost:11000'+path,
    evaluateHandle:() => ({evaluate:() => same,dispose:() => { ++disposed; }}),
    waitForResponse:fn => new Promise(resolve => {
      listener = () => {
        assert.equal(fn({url:() => origin+'/other'}),false);
        assert.equal(fn({url:() => config,request:() => ({...request})}),false);
        const response = {request:() => request,url:() => config,ok:() => ok};
        assert.ok(fn(response));
        resolve(response);
      };
    })
  };
  const retry = await interruptDiscovery(page,origin);
  issue();
  assert.equal(sent,1);
  path = '/titles/game';
  try {
    await retry({
      waitFor:() => { if (!skip) issue(); },
      click:() => {
        assert.equal(aborted,1);
        issue();
        if (duplicate) issue();
        if (early) watch({url:() => 'http://localhost:11000'+early});
        listener();
      }
    },{
      waitFor:() => {
        if (unreadable) throw Error('Resume never became available');
        issue({...request,frame:() => ({})});
      }
    });
  } finally {
    assert.equal(disposed,1);
    assert.equal(watch,null);
    assert.equal(intercept,null);
  }
  assert.equal(sent,3);
}

test('title discovery requires a new successful request before a grant in the same document',async () => {
  await exercise();
  await assert.rejects(exercise({skip:true}),/Missing discovery interruption/);
  await assert.rejects(exercise({unreadable:true}),/Resume never became available/);
  for (const change of [{ok:false},{same:false},{duplicate:true},{early:'/api/releases/fixture/manifest'},
    {early:'/delivery/content/fixture'}])
    await assert.rejects(exercise(change),/Missing same-page discovery retry/);
});
