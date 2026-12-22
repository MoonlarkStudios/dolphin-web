// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import test from 'node:test';
import {schedule,verifySelection} from './qualification/run.mjs';
import {parentEntries} from './qualification/romd/verify.mjs';
import {counters} from './qualification/romd/play.mjs';
import './qualification/romd/session.test.mjs';

test('the parent screen validates the study recipe and projects only ordered entries', () => {
  const owners = [0x80000000,0x80000200,0x80000400].map((entry,i) => ({
    entry, entries:[entry,entry+16], lengths:[4,i === 2 ? 2 : 4], digest:'a'.repeat(64)
  }));
  const edges = [{target:1,block:0}];
  const read = () => parentEntries(Buffer.from(JSON.stringify({owners,edges,private:'discard'})));
  assert.deepEqual(read(),owners.map(o => o.entries));
  owners[1].entries[1]++;
  assert.throws(read,/Invalid parent/);
  assert.throws(() => parentEntries(Buffer.from('private')),{message:'Invalid parent comparison recipe'});
});

test('picture tracing is confined to the verified release and never used for scoring',() => {
  const run = (...args) => schedule(...args,'--trace-pictures');
  const args = ['compatibility','release',30,'reference'];
  const arms = run(...args);
  assert.deepEqual(arms.map(arm => arm.pictures),[false,true,true,false]);
  assert.deepEqual(schedule(...args,'--profile-pictures').map(a => a.pictures),[true,'profile','profile',true]);
  const compile = schedule(...args,'--compare-lazy');
  assert.deepEqual(compile.map(a => a.compilation),['default','eager','eager','default']);
  assert.ok(compile.every(a => a.pictures === 'profile' && !a.motion));
  for (const [i,value] of ['performance','baseline',60,'midrange'].entries())
    assert.throws(() => schedule(...args.with(i,value),'--compare-lazy'));
  assert.throws(() => schedule('performance','release',30,'reference','--profile-pictures'));
  assert.ok(arms.every(a => a.profile === 'reference' && a.variant === 'release' && !a.motion));
  for (const [i,value] of ['performance','baseline',60,'midrange'].entries())
    assert.throws(() => run(...args.with(i,value)));
});

test('only diagnostic steering runs change the last switch, keeping the baseline fixed',() => {
  const run = (...args) => schedule(...args,'--compare-steering');
  const arms = run('compatibility','baseline',20,'reference');
  assert.deepEqual(arms.map(arm => arm.steering),['standard','delayed','delayed','standard']);
  assert.ok(arms.every(a => a.profile === 'reference' && a.variant === 'baseline' && !a.motion));
  assert.throws(() => run('performance','baseline',20,'reference'));
  assert.throws(() => run('compatibility','rust',20,'reference'));
  assert.throws(() => run('compatibility','baseline',21,'reference'));
  assert.throws(() => run('compatibility','baseline',20,undefined));
});

test('canvas sampling can be removed or counterbalanced only for paired quality observations', () => {
  const args = ['compatibility','assembly',20,'reference'];
  const both = schedule(...args,'--compare-motion');
  assert.equal(both.length,8);
  assert.deepEqual(both.filter(a => a.motion).map(a => a.variant),['rust-inline','rust','rust','rust-inline']);
  assert.deepEqual(both.filter(a => !a.motion).map(a => a.variant),['rust','rust-inline','rust-inline','rust']);
  assert.ok(schedule(...args,'--no-motion').every(a => a.motion === false));
  assert.throws(() => schedule('performance','rust',20,undefined,'--compare-motion'));
  assert.throws(() => schedule('compatibility','release',20,'reference','--compare-motion'));
  assert.throws(() => schedule(...args,'--unknown'));
});

test('controlled runs use both orders without substituting the release',() => {
  const plan = schedule('performance','rust',30);
  assert.deepEqual(plan.map(a => a.variant),['baseline','rust','rust','baseline']);
  assert.ok(plan.every(a => a.profile === 'reference'));
  assert.deepEqual(schedule('performance','assembly',20).map(r => r.variant),
    ['rust-inline','rust','rust','rust-inline']);
  assert.throws(() => schedule('performance','assembly',5));
  assert.throws(() => schedule('smoke','assembly',20));
  assert.throws(() => schedule('performance','release',30));
  assert.throws(() => schedule('performance','rust',10));
  assert.throws(() => schedule('release','rust',30));
  assert.throws(() => schedule('endurance','baseline',31));
  assert.throws(() => schedule('smoke','unknown',30));
  assert.throws(() => schedule('smoke','release',NaN));
});

test('matrix changes one physical profile at a time and endurance accepts its fixed durations',() => {
  assert.deepEqual(schedule('compatibility','release',15).map(a=>a.profile),
    ['reference','midrange','older','budget','constrained','stress']);
  assert.deepEqual(schedule('compatibility','release',20,'constrained'),[{variant:'release',profile:'constrained'}]);
  assert.throws(() => schedule('performance','rust',20,'reference'));
  assert.throws(() => schedule('compatibility','pair',20));
  assert.deepEqual(schedule('compatibility','pair',20,'budget'),
    ['baseline','rust','rust','baseline'].map(variant => ({profile:'budget',variant})));
  assert.throws(() => schedule('compatibility','release',20,'missing'));
  for (const seconds of [900,1800,3600,28800])
    assert.deepEqual(schedule('endurance','baseline',seconds),[{variant:'baseline',profile:'reference'}]);
});

test('the assembly control retains the pinned compiler, linked core and exact inline member',() => {
  const pin = name => ({directory:name,manifestSha256:name});
  const pair = {coreSha256:'core',baseline:pin('a'),rust:pin('b'),worker:{sha256:'wasm'},
    inline:pin('c'),assembly:'worker'};
  const {assembly,inline,...common} = pair;
  const projected = {...common,rust:inline};
  const selection = {variant:'rust',identity:'c',diagnostics:true};
  const active = {variant:'rust',diagnostics:true,pair:projected};
  assert.deepEqual(schedule('compatibility','assembly',20,'reference').map(r=>r.variant),
    ['rust-inline','rust','rust','rust-inline']);
  const verify = (p,request='rust-inline') => verifySelection(request,selection,active,p);
  assert.deepEqual(verify(pair),{worker:'wasm',assembly:'inline'});
  assert.deepEqual(verifySelection('rust',{...selection,identity:'b'},{...active,pair},pair),
    {worker:'wasm',assembly});
  for (const bad of [{inline:pair.rust},{coreSha256:'other'},{baseline:pin('other')},{worker:{sha256:'other'}}])
    assert.throws(()=>verify({...pair,...bad}));
  assert.throws(()=>verify(pair,'rust'));
  assert.throws(()=>verify(pair,'release'));
});

test('tick windows reject resets, fallback and lost chaining',() => {
  const start = {at:0,ticks:100,frames:0xffffffff,epoch:3,regions:{ready:true,chained:1}};
  const end = {at:2000,ticks:486000100,frames:29,epoch:3,regions:{ready:true,chained:3}};
  assert.deepEqual(counters(start,end).guest,{speedPercent:50,guestSeconds:1,elapsedMs:2000,xfbOutputs:30});
  for (const bad of [{ticks:100},{at:0},{epoch:4},{regions:start.regions},{regions:{ready:false,chained:3}}])
    assert.throws(()=>counters(start,{...end,...bad}));
});
