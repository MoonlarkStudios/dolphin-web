// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import test from 'node:test';
import {interruptManifest} from './manifest-retry.mjs';

const url = 'http://localhost:10000/api/releases/fixture/manifest';
const timeout = 'Preparing your game timed out. Check your connection and try again.';

async function exercise({message = timeout,preload,early,repeat = url,frame = 0,ok = true,same = true} = {}) {
  let watch, intercept, listener, aborted = 0, sent = 0, disposed = 0;
  const issue = path => intercept({
    request:() => ({method:() => 'POST',url:() => path}),
    abort:() => { ++aborted; },continue:() => { ++sent; }
  });
  const page = {
    on:(_,fn) => { watch = fn; },off:(_,fn) => { assert.equal(fn,watch); watch = null; },
    route:(_,fn) => { intercept = fn; },unroute:(_,fn) => { assert.equal(fn,intercept); intercept = null; },
    url:() => 'http://localhost:10000/titles/game/releases/fixture/play',
    evaluateHandle:() => ({evaluate:() => same,dispose:() => { ++disposed; }}),
    waitForResponse:fn => new Promise(resolve => {
      listener = () => {
        const response = {request:() => ({method:() => 'POST'}),url:() => repeat,ok:() => ok};
        assert.ok(fn(response));
        resolve(response);
      };
    }),
    locator:() => ({
      locator:() => ({count:() => frame}),
      getByRole:role => role === 'alert' ? {first:() => ({
        waitFor:() => { issue(url); if (preload) watch({url:() => preload}); },
        getByText:text => ({isVisible:() => text === message})
      })} : {click:() => {
        assert.equal(aborted,1);
        issue(repeat);
        if (early) watch({url:() => early});
        listener();
      }}
    })
  };
  const check = await interruptManifest(page);
  try { await check(); }
  finally {
    assert.equal(disposed,1);
    assert.equal(aborted,repeat === url ? 1 : 2);
    assert.equal(watch,null);
    assert.equal(intercept,null);
  }
  assert.equal(sent,1);
}

test('a withheld grant needs one successful retry in the same document',async () => {
  await exercise();
  for (const change of [{message:'Other failure'},{ok:false},{frame:1},{same:false},
    {early:'http://localhost:10000/delivery/content/fixture'},
    {preload:'http://localhost:10000/delivery/content/fixture'},{repeat:url+'-other'}])
    await assert.rejects(exercise(change));
});
