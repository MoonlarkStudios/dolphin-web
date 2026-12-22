// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {resolve} from 'node:path';
import {dispatchDifference,readDispatch} from './rust-regions/dispatch-exit.js';
import {dispatchModule,dispatchRoutes} from './rust-regions/dispatch-routes.mjs';
import {dispatchEnvironment,gatherSchedule,scoreGather} from './rust-regions/gather-study.mjs';

test('dispatch reads require a complete visit and reject a racing update', () => {
  const cells = [9,0,4,120,2,3];
  assert.deepEqual(readDispatch(i => cells[i]),cells);
  assert.equal(readDispatch(i => i === 2 ? 3 : cells[i]),undefined);
  let visits = 9;
  assert.equal(readDispatch(i => i === 0 ? visits++ : cells[i]),undefined);
  // Only populated keys are stable across the opening snapshot.
  const before = [[4,2,0,2,0,0,0]];
  const after = [[4,...cells]];
  assert.deepEqual(dispatchDifference(before,after),[[4,7,0,2,120,2,3]]);
  for (const [i,value] of [[0,8],[1,8],[2,4],[3,0],[6,-1]]) {
    const row = after[0].slice();
    row[i] = value;
    assert.throws(() => dispatchDifference(before,[row]),/delta/);
  }
  assert.throws(() => dispatchDifference(before,[]),/roster/);
});

test('dispatch wraps only the audited assembler and installs the recipe before optimization', () => {
  const map = 'const entryOwner = new Map();';
  const code = 'const originalCode = code.length-countGrowth;';
  const routes = new Map();
  const transform = dispatchRoutes(routes,(_path,bytes) => 'original '+bytes,
    {mode:'timing',recipe:[[4,8]]});
  assert.ok(routes.has('/player/dispatch-exit.wasm'));
  assert.equal(transform('/other','value'),'original value');
  assert.match(transform('/player/devices/aot-optimizer.js','setup'),/exitCompiler,\[\[4,8\]\]\);/);
  const patched = transform('/player/devices/aot-region-module.js',map+code);
  assert.ok(patched.indexOf('exits.patch') < patched.indexOf(map));
  assert.ok(patched.indexOf('exits.record') > patched.indexOf(code));
  for (const text of [map,code,map+code+map,map+code+code]) assert.throws(() => dispatchModule(text));
  assert.throws(() => dispatchRoutes(routes,null,{mode:'timing',recipe:[[4,'x']]}));
});

test('dispatch runs all five passes in every browser arm and isolates probe counters', () => {
  const parent = {BENCH_CPU:'1',BENCH_GATHER_STORE:'hits',BENCH_DISPATCH_TRAINING:'stale',
    BENCH_DISPATCH_EXIT:'verify',BENCH_PLACEMENT_AUDIT:'1',BENCH_RUST_REGIONS:'hits'};
  const trials = gatherSchedule('8-11',1,'dispatch','DCBAE');
  assert.equal(trials.length,60);
  assert.equal(trials.slice(0,10).map(t => t.scene+t.id).join(''),'DPDHCPCHBPBHAPAHEPEH');
  for (const trial of trials) {
    const {id,scene} = trial;
    if (id === 'N') continue;
    const e = dispatchEnvironment(trial,['disc','state'],'out/profile',parent);
    assert.equal(e.BENCH_PLACEMENT_BATCH,'1');
    assert.equal(e.BENCH_DISPATCH_EXIT,({A:'control',B:'timing',C:'control',D:'timing',P:'train',H:'verify'})[id]);
    assert.equal(e.BENCH_DISPATCH_TRAINING,id === 'P' ? undefined : resolve('out',scene+'-0-P.json'));
    assert.equal(e.BENCH_GATHER_STORE,'CD'.includes(id) ? 'timing' : 'control');
    assert.ok(!Object.keys(e).some(k => /^BENCH_(RUST|CPU|PLACEMENT_AUDIT)/.test(k)));
  }
  assert.throws(() => dispatchEnvironment({id:'B',scene:'../D'},[],'profile'));
  const prefix = trials.slice(0,10).map(({id,scene,pass}) => ({id,scene,pass,
    counts:{sites:20,visits:1e6,predictions:4,covered:9e5,hits:9e5,local:2,external:2}}));
  assert.equal(scoreGather(prefix,trials,true,'dispatch').probes.D.P.visits,1e6);
  prefix[0].counts.address = 4;
  assert.throws(() => scoreGather(prefix,trials,true,'dispatch'),/dispatch totals/);
});
