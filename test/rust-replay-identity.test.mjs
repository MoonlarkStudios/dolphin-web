// SPDX-License-Identifier: GPL-2.0-or-later
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {runInNewContext} from 'node:vm';
import {exposeReplayAdapter,replayAdapter,replayHistory} from './rust-regions/replay-identity.mjs';

const path = '/data/cores/dolphin-webgpu/replay.js';
function page(architecture) {
  const rendererDiagnostics = {
    adapter:{selected:true,vendor:'vendor',architecture,features:['texture'],limits:{maxTextureDimension2D:8192}},
    device:{created:true,features:[]}
  };
  const scope = {rendererDiagnostics,renderGpu:{device:{}}};
  runInNewContext(exposeReplayAdapter(path,Buffer.from('// pinned source')),scope);
  return {workers:() => [{url:() => 'http://127.0.0.1'+path,
    evaluate:f => runInNewContext('('+f+')()',scope)}]};
}

test('adapter evidence requires the existing presenter and only records its digest',async () => {
  const data = Buffer.from('ordinary source');
  assert.equal(exposeReplayAdapter('/other',data),data);
  const a = await replayAdapter(page('one'));
  assert.match(a,/^[a-f0-9]{64}$/);
  assert.equal(a,await replayAdapter(page('one')));
  assert.notEqual(a,await replayAdapter(page('two')));
  await assert.rejects(replayAdapter(page(null)),/Missing replay adapter/);
  await assert.rejects(replayAdapter({workers:() => []}),/one active/);
});

test('comparison detects repeated measurements even with reordered keys in nested objects',() => {
  const first = {m:3,n:{x:1,y:[{a:1,b:2}]}};
  const copy = {n:{y:[{b:2,a:1}],x:1},m:3};
  const record = replayHistory();
  record(first,false);
  assert.throws(() => record(copy,false),/Duplicate/);
  assert.throws(() => replayHistory([first])(copy,true),/Duplicate/);
});

test('adapter changes or partial coverage invalidate orders, fully legacy ledgers still replay',() => {
  const row = (id,digest) => ({id,gpu:{adapterDigest:digest}});
  const record = replayHistory(), old = replayHistory();
  record(row(1,'a'.repeat(64)),false);
  record({id:2},true);
  record(row(3,'a'.repeat(64)),false);
  assert.throws(() => record(row(4,'b'.repeat(64)),false),/Changed replay adapter/);
  assert.throws(() => record({id:5},false),/Changed replay adapter/);
  old({id:1},false);
  old({id:2},false);
  assert.throws(() => old(row(3,'bad'),false),/Invalid replay adapter/);
  assert.throws(() => old(row(4,'a'.repeat(64)),false),/Changed replay adapter/);
});
