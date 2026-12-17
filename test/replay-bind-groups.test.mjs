import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

function replay() {
  const worker = {
    self:{addEventListener() {}},
    webGpuObjects:{bindGroupSamplingMasks:new Map()},
    vpDiagBgTexByBinding:undefined
  };
  runInNewContext(readFileSync('emulatorjs/gpu-worker.js', 'utf8'), worker);
  return worker;
}

test('bind-group churn retains only live texture IDs and sampling masks without diagnostics', () => {
  const worker = replay();
  const {self, webGpuObjects:{bindGroupSamplingMasks:masks}, retireBindGroupMetadata:retire} = worker;
  retire(17); // A uniform group has no texture entry.
  assert.equal(self._wgBgTex, undefined);
  self._wgBgTex = {};
  for (let id = 1; id <= 10000; id++) {
    self._wgBgTex[id] = 46;
    masks.set(id, '0/0');
    self._wgCurBg1 = id;
    if (id > 2) retire(id - 2);
  }
  assert.deepEqual(Object.keys(self._wgBgTex), ['9999', '10000']);
  assert.deepEqual([...masks.keys()], [9999, 10000]);
  assert.equal(self._wgCurBg1, 10000);
  assert.equal(self._wgBgAll, undefined);
  assert.equal(worker.vpDiagBgTexByBinding, undefined);
});

test('retirement after diagnostics stop removes per-group references and preserves texture history', () => {
  const worker = replay();
  const {self, retireBindGroupMetadata:retire} = worker;
  self._wgCurBg1 = 23;
  self._wgBgTex = {23:45, 27:45};
  self._wgBgAll = {23:'first', 27:'second'};
  self._wgCpyExtra = new Set([45]);
  worker.vpDiagBgTexByBinding = new Map([[23, {0:45}], [27, {0:45}]]);
  worker.vpDiagDone = true;
  retire(23);
  retire(23);
  assert.equal(self._wgCurBg1, undefined);
  assert.deepEqual(self._wgBgTex, {27:45});
  assert.deepEqual(self._wgBgAll, {27:'second'});
  assert.deepEqual([...worker.vpDiagBgTexByBinding], [[27, {0:45}]]);
  assert.deepEqual([...self._wgCpyExtra], [45]);
});
