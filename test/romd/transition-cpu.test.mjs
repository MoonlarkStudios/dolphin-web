// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {core,digest} from '../../scripts/player-package.mjs';
import {packageCore} from '../../scripts/release-frontend.mjs';
import {linkSymbols,workerLookup} from './transition-cpu.mjs';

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
