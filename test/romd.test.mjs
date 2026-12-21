// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import test from 'node:test';
import {summarizePresentation} from './presentation.mjs';
import {windowCount} from './romd/playback.mjs';
import './romd/session.test.mjs';
import './romd/execution.test.mjs';

test('ROMD playback durations use whole 30-second windows',() => {
  assert.equal(windowCount(),1);
  assert.deepEqual(['120','900','1800','3600'].map(windowCount),[4,30,60,120]);
  for (const value of ['30s','',null,'0','1','3650']) assert.throws(() => windowCount(value));
});

test('extended presentation tails cover both boundaries and ignore repeated or late submissions',() => {
  const frames = [{at:5,kind:'new'},{at:15,kind:'new'},{at:40,kind:'repeat'},{at:120,kind:'new'}];
  const sample = {from:0,to:100,frames};
  const result = summarizePresentation(sample,{extended:true});
  assert.equal(result.p50Ms,10);
  assert.equal(result.p999Ms,85);
  assert.equal(result.repeat,1);
  assert.equal(result.new,2);
  assert.equal(summarizePresentation(sample).p50Ms,undefined);
});
