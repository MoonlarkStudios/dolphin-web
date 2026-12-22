// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {gapContext} from './rust-regions/gap-context.mjs';
import {checkGaps} from './rust-regions/parent-audio.mjs';

test('schedule holes are checked against coverage and aligned to the field clock', () => {
  const marks = Array.from({length:1441},(_,i)=>({
    name:'dolphin.field.'+i,ts:100000+i*10000+(i>99?20000:0),tts:5000*i
  }));
  marks.push({name:'dolphin.audio.start',ts:0});
  const clocks = Array.from({length:151},(_,i)=>[i*100,i/10]);
  const sample = {clocks,start:0,intervals:[{at:0,end:1.11},{at:1.114,end:15,queued:1.114},
    {at:1.114,end:1.115},{at:1.112,end:1.112}]};
  const window = {from:.1,to:14.52};
  const actual = {uncoveredMs:4,gapsOver1Ms:1};
  const [gap] = gapContext(sample,marks,window,actual);
  assert.equal(gap.nearbyMaxMs,30);
  assert.equal(gap.nearbyCpuMs,5);
  assert.equal(gap.resumeLeadMs,0);
  assert.equal(gap.clockSpanMs,100);
  const sampleReport = {source:'openal',gaps:[gap],gameplay:{...actual,seconds:14.42,worstGapMs:4}};
  assert.deepEqual(checkGaps(sampleReport), [gap]);
  for (const change of [{atMs:14422},{nearbyCpuMs:35},{resumeLeadMs:-1},{durationMs:2},
    {clockSpanMs:NaN}]) {
    assert.throws(() => checkGaps({...sampleReport,gaps:[{...gap,...change}]}));
  }
  assert.throws(() => checkGaps({...sampleReport,gaps:[]}));
  assert.throws(() => checkGaps({...sampleReport,source:'worklet'}));
  assert.throws(()=>gapContext(sample,marks,window,{...actual,gapsOver1Ms:0}));
  assert.throws(()=>gapContext(sample,marks,window,{...actual,uncoveredMs:2}));
  assert.throws(()=>gapContext(sample,marks.slice(4),window,actual));
});
