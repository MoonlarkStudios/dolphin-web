// SPDX-License-Identifier: GPL-2.0-or-later
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';

// Model the gap between content_load_state queuing a path and
// task_load_handler opening it. Use only synthetic in-memory contents.
test('an earlier cleanup cannot unlink the queued input of a later restore',() => {
  const window = {};
  const pending = new Map();
  let now = 0, next = 0;
  function advance(ms) {
    now += ms;
    for (const [id,{due,run}] of pending) {
      if (due > now) continue;
      pending.delete(id);
      run();
    }
  }
  runInNewContext(readFileSync('emulatorjs-build/GameManager.js','utf8'),{
    window,
    setTimeout(run,delay) {
      pending.set(++next,{due:now+delay,run});
      return next;
    },
    clearTimeout:id => pending.delete(id)
  });
  const files = new Map();
  const paths = [];
  const manager = Object.assign(Object.create(window.EJS_GameManager.prototype),{
    EJS:{},
    FS:{
      writeFile:(path,data) => files.set(path,data),
      unlink:path => files.delete('/'+path)
    },
    functions:{loadState:path => paths.push('/'+path)}
  });
  for (let i=1; i<=12; ++i) {
    const bytes = Uint8Array.of(i);
    manager.loadState(bytes);
    advance(2);
    assert.deepEqual(files.get(paths.shift()),bytes);
    assert.equal(files.size,1);
    advance(4997);
  }
  assert.equal(files.size,1);
  advance(1);
  assert.equal(files.size,0);
  assert.equal(pending.size,0);
});
