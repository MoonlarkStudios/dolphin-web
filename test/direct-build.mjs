import {test} from 'node:test';
import './audio-reserve-direct.mjs';
import {checkLinkedSettings} from './linked-settings.mjs';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {posix} from 'node:path';
import ts from 'typescript';
import {browserEngine, checkStagedTimer} from '../scripts/browser-engine.mjs';

const regions = process.env.DOLPHIN_TEST_REGIONS === '1';
const read = name => readFileSync((regions ? 'libretro-build/host-regions/' : 'libretro-build/host/') + name);

test('only the ordinary browser engine is visible in the direct demo', () => {
  checkStagedTimer(undefined, regions);
  const {js, wasm} = browserEngine(false);
  assert.ok(js.equals(read('engine.js')));
  assert.ok(wasm.equals(read('engine.wasm')));
  checkLinkedSettings(wasm);
  const files = JSON.parse(read('files.json'));
  assert.deepEqual(files.filter(name => name.endsWith('.wasm')),
    regions ? ['region-policy.wasm', 'engine.wasm'] : ['engine.wasm']);
  assert.equal(files.includes('regions.js'), regions);
  assert.equal(read('region-build.js').toString().trim(),
    regions ? "export {beginRegions} from './regions.js';" : 'export const beginRegions = null;');
  assert.ok(!files.some(name => /core-host|upstream-discio-worker|libretro|retroarch|probe\/|\.symbols$/.test(name)));
});

test('device allowlist matches static imports plus the explicit worker and worklet entries', () => {
  const files = JSON.parse(read('files.json'));
  // These scripts are started with a URL, outside the static import graph.
  const graph = new Set(['index.js','frame.js','worker.js','devices/replay.js','devices/audio-worklet-processor.js']);
  if (regions) graph.add('region-compiler.js');
  for (const name of graph) {
    assert.ok(files.includes(name), 'Missing staged dependency ' + name);
    if (name === 'engine.js') continue; // Emscripten glue is verified as a binary pair.
    const unit = ts.createSourceFile(name, read(name).toString(), ts.ScriptTarget.Latest);
    for (const statement of unit.statements) {
      const path = statement.moduleSpecifier?.text;
      if (!path) continue;
      assert.ok(path.startsWith('./'), 'Expected a staged module in ' + name);
      graph.add(posix.join(posix.dirname(name), path));
    }
  }
  assert.deepEqual([...graph].sort(), files.filter(name => name.endsWith('.js')).sort());
});
