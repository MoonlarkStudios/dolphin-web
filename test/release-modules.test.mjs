// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {selectReleaseModules} from '../scripts/release-modules.mjs';

const prefix = '/data/cores/dolphin-webgpu/';
const replay = `
  import './wgpu-device-lifecycle.js';
  export * from './harness-pipeline-log.js';
  // import './bootstrap.js';
  const text = "import('./wasm/demo-core.js')";
  function standalone(coreUrl) {
    import(coreUrl);
    import('./aot-plan.js');
    new Worker(new URL('./wgpu-renderer-worker-probe.js', import.meta.url));
  }
`;

function fixture() {
  const planner = new Map(Object.entries({
    'mounted-regions.js': `
      import './regions.js';
      import './region-volume.js';
      import './region-store.js';
      import './devices/aot-assembler-worker.js';
      import('./compiler/index.js');
      import('./devices/aot-plan.js');
    `,
    'regions.js': "import './region-warmup.js'; new URL('./region-policy.wasm', import.meta.url);",
    'region-policy.wasm': 'policy',
    'region-volume.js': "new Worker(new URL('./region-planner.js', import.meta.url));",
    'region-store.js': "new Worker(new URL('./region-store-worker.js', import.meta.url));",
    'region-store-worker.js': 'export {};',
    'region-planner.js': "import './devices/aot-plan-worker.js';",
    'region-warmup.js': "new Worker(new URL('./region-compiler.js', import.meta.url));",
    'region-compiler.js': "import './devices/aot-compiler-worker.js';",
    'devices/aot-compiler-worker.js': 'export {};',
    'devices/aot-plan.js': 'export {};',
    'devices/aot-plan-worker.js': "new URL('./aot-plan-worker.js', import.meta.url);",
    'devices/aot-assembler-worker.js': "new URL('./aot-assembler-worker.js', import.meta.url);",
    'compiler/index.js': "new URL('./' + name + '-worker.wasm', import.meta.url);",
    'compiler/region-worker.wasm': 'region',
    'compiler/paired-worker.wasm': 'paired'
  }).map(([name, text]) => [name, Buffer.from(text)]));
  const upstream = {
    'relaxed-madd-probe.js': 'export {};',
    'wgpu-device-lifecycle.js': "export * from './wgpu-integrity.js';",
    'wgpu-integrity.js': "import './wgpu-device-lifecycle.js';",
    'harness-pipeline-log.js': 'export {};',
    'bootstrap.js': "import './app.js';",
    'aot-plan.js': 'export {};',
    'wgpu-renderer-worker-probe.js': 'export {};',
    'wasm/demo-core.js': 'export {};'
  };
  const modules = ['src/upstream-discio-worker.js', ...Object.keys(upstream).map(name => 'src/' + name)];
  const assets = new Map([['/disc.js', Buffer.from('disc')]]);
  for (const [name, bytes] of planner) assets.set(prefix + name, bytes);
  for (const [name, text] of Object.entries(upstream)) assets.set(prefix + name, Buffer.from(text));
  assets.set(prefix + 'replay.js', Buffer.from(replay));
  assets.set(prefix + 'host.js', Buffer.from("new WorkerClass(new URL('./replay.js', import.meta.url));"));
  return {assets, planner, modules, select:() => selectReleaseModules(assets, planner, modules)};
}

test('release keeps static imports, re-exports, workers and the mounted compiler without standalone tools', () => {
  const {assets, planner, select} = fixture();
  select();
  const names = ['host.js', 'replay.js', 'relaxed-madd-probe.js', 'wgpu-device-lifecycle.js',
    'wgpu-integrity.js', 'harness-pipeline-log.js', ...planner.keys()];
  assert.deepEqual(new Set(assets.keys()), new Set(['/disc.js', ...names.map(name => prefix + name)]));
});

test('the entire staged inventory is checked before filtering, including omitted inputs', () => {
  const {assets, select} = fixture();
  assets.set(prefix + 'unknown.js', Buffer.from('extra'));
  assert.throws(select, /Unexpected staged GPU asset/);
  assets.delete(prefix + 'unknown.js');
  assets.delete(prefix + 'bootstrap.js');
  assert.throws(select, /Missing staged asset bootstrap/);
  assets.set(prefix + 'bootstrap.js', Buffer.from('demo'));
  assets.set(prefix + 'compiler/paired-worker.wasm', Buffer.from('old'));
  assert.throws(select, /Stale region asset/);
  assert.ok(assets.has(prefix + 'bootstrap.js'));
});

test('new imports and indirect resources require deliberate review', () => {
  for (const [extra, reason] of [
    ["import './wasm/demo-core.js';", /Unreviewed release module/],
    ["export * from './bootstrap.js';", /Unreviewed release module/],
    ["import './missing.js';", /Missing release dependency/],
    ["import '../outside.js';", /Invalid module path/],
    ["import('https://example.invalid/tool.js');", /Unreviewed dynamic resource/],
    ["new Worker(new URL('./bootstrap.js', import.meta.url));", /Unreviewed dynamic resource/],
    ["new Worker('./bootstrap.js');", /Unreviewed worker/],
    ['import(otherCore);', /Unreviewed dynamic resource/],
    ['import {', /Invalid staged JavaScript/]
  ]) {
    const {assets, select} = fixture();
    assets.set(prefix + 'replay.js', Buffer.from(replay + extra));
    assert.throws(select, reason, extra);
  }
});

test('an orphaned worker fails selection even if present in a matching build', () => {
  const {assets, planner, select} = fixture();
  planner.set('region-warmup.js', Buffer.from('export {};'));
  assets.set(prefix + 'region-warmup.js', planner.get('region-warmup.js'));
  assert.throws(select, /Unreachable release dependency region-compiler/);
});
