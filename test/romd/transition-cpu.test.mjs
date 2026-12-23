// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {core,digest} from '../../scripts/player-package.mjs';
import {packageCore} from '../../scripts/release-frontend.mjs';
import {compilerWindow} from '../restore-compiler.mjs';
import {linkSymbols,transitionCompilation,workerLookup} from './transition-cpu.mjs';

test('one worker trace measures lazy compilation over the full fresh hold and peak VI separately',() => {
  const start = 1_700_000_000_000, anchors = {start,finish:start+200};
  const marks = ['start','finish'].map((key,i) => ({
    name:'dolphin.transition.'+key,pid:8,tid:9,ts:10_000+i*200_000}));
  const trace = compilerWindow({pid:8,tid:7});
  trace.collect({value:[[5,30],[15,20],[100,129],[133,139],[1,200,9]].map(([a,b,tid=7]) =>
    ({pid:8,tid,cat:'v8.wasm',ph:'X',name:'wasm.CompileLazy',ts:10_000+1000*a,dur:1000*(b-a)}))});
  const bounds = {from:start+20,to:start+120,fresh:{from:start+10,to:start+135}};
  const measure = () => transitionCompilation(trace,marks,anchors,bounds,(a,b) => (b-a)/1000);
  const row = measure();
  assert.equal(row.scheduler,100);
  assert.equal(row.compilation.lazyWallMs,30);
  assert.equal(row.compilation.lazy.crossing,2);
  assert.equal(row.freshCompilation.lazyWallMs,51);
  assert.equal(row.freshCompilation.lazyOverlaps,1);
  assert.equal(row.freshCompilation.lazy.completed,2);
  assert.equal(row.freshCompilation.lazy.crossing,2);
  assert.equal(row.freshCompilation.coverage.lazy,4);
  assert.equal(row.freshCompilation.lazy.cpuMs,null);
  assert.ok(!JSON.stringify(row).includes(String(start)));
  bounds.fresh = {from:start+130,to:start+190};
  assert.equal(measure().freshCompilation.lazyWallMs,6);
  bounds.fresh.from = start-1;
  assert.throws(measure,/transition clocks/);
  bounds.fresh = null;
  assert.equal(measure().freshCompilation,null);
  assert.equal(measure().compilation.lazyWallMs,30);
});

test('worker discovery requires one exact match and drains before detaching',async () => {
  for (const mode of ['unique','lost','duplicate','missing','invalid']) {
    const session = new EventEmitter();
    let detached = false;
    session.detach = async () => { detached = true; };
    session.send = async method => {
      if (method === 'Tracing.start') return;
      assert.equal(method,'Tracing.end');
      const event = id => ({name:'TracingSessionIdForWorker',pid:15,
        args:{data:{workerId:id,workerThreadId:mode === 'invalid' ? -1 : 31,url:'private'}}});
      const value = [event('other'),{name:'unrelated'}];
      if (mode !== 'missing') value.push(event('guest'));
      if (mode === 'duplicate') value.push(event('guest'));
      session.emit('Tracing.dataCollected',{value});
      session.emit('Tracing.tracingComplete',{dataLossOccurred:mode === 'lost'});
    };
    const finish = await workerLookup({newBrowserCDPSession:async () => session});
    if (mode === 'lost') await assert.rejects(finish(),/lost events/);
    else {
      const find = await finish();
      if (mode === 'unique') assert.deepEqual(find('guest'),{pid:15,tid:31});
      else assert.throws(() => find('guest'),/Ambiguous/);
    }
    assert.ok(detached);
  }
});

test('profile symbols require the matching released gzip members and loader',t => {
  const directory = mkdtempSync(join(tmpdir(),'romd-symbols-'));
  t.after(() => rmSync(directory,{recursive:true,force:true}));
  const names = ['dolphin_libretro.js','dolphin_libretro.wasm','core.json','build.json','license.txt'];
  const members = Object.fromEntries(names.map(name => [name,Buffer.from(name)]));
  const map = '6:CachedInterpreter::Run()\n8:CachedInterpreter::ExecuteOneBlock(bool)\n';
  for (const name of names) writeFileSync(join(directory,name),members[name]);
  writeFileSync(join(directory,'dolphin_libretro.js.symbols'),map);
  const {data,script} = packageCore(members);
  const files = {[core]:digest(data),'data/src/compression.js':digest(script)};
  const linked = linkSymbols(directory,files,digest(map));
  assert.equal(linked.symbols.get(6),'CachedInterpreter::Run()');
  assert.equal(linked.mapDigest,digest(map));
  assert.throws(() => linkSymbols(directory,files),/Different transition symbols/);
  assert.throws(() => linkSymbols(directory,files,digest('stale')),/Different transition symbols/);
  assert.throws(() => linkSymbols(directory,{[core]:files[core]}),/Different transition core/);
  writeFileSync(join(directory,'dolphin_libretro.wasm'),'different');
  assert.throws(() => linkSymbols(directory,files),/Different transition core/);
});
