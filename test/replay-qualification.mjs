// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {runInNewContext} from 'node:vm';

const replay = readFileSync('emulatorjs-build/dolphin-webgpu/replay.js','utf8');

test('the player never enables upstream commands or allocates a pipeline trace on load',() => {
  assert.doesNotMatch(replay,/self\.addEventListener\(["']message["']/);
  assert.match(replay,/let harnessPipelineLog = null;/);
  assert.equal(replay.match(/createPipelineLog\(/g)?.length,1);
  assert.match(replay,/if \(payload\.pipeline\) \{\s*harnessPipelineLog \?\?= createPipelineLog\(\);\s*harnessPipeline = true;/);
});

test('ordinary replay creates and prewarms shaders without retaining or logging diagnostic sources',async () => {
  const body = replay.match(/^function replayCreateShader\([^]*?^\}/gm);
  assert.equal(body?.length,1);
  const logs = [], compiled = [], warm = [];
  const webGpuObjects = {shaders:new Map(),shaderOk:0,shaderFail:0};
  const self = {};
  const heap = new Uint8Array(new SharedArrayBuffer(8192));
  const renderGpu = {device:{createShaderModule({code}) {
    compiled.push(code);
    const messages = code.includes('invalid') ?
      [{type:'error',message:'bad shader',lineNum:2,linePos:4}] : [];
    return {async getCompilationInfo() { return {messages}; }};
  }}};
  // Intentionally omit the viewport maps. Accessing them in ordinary
  // rendering would fail shader processing or record a diagnostic.
  const create = runInNewContext('('+body[0]+')',{
    self,renderGpu,webGpuObjects,webGpuTextDecoder:new TextDecoder(),
    moduleInstance:{HEAPU8:heap},pipelinePrewarm:{noteShader:(...args) => warm.push(args)},
    vpDiagDone:true,wgpuDeepReplayDiagnostics:false,harnessWgslCorpus:null,
    dropSampler:null,console:{log:message => logs.push(message)}
  });
  const sources = ['@location(0) fn main() '+ 'v'.repeat(5100),
    'discard '+ 'f'.repeat(4100),'invalid source body'];
  for (const [i,code] of sources.entries()) {
    const bytes = Buffer.from(code);
    heap.set(bytes,8);
    create(i+1,8,bytes.length,i ? 2 : 0);
    await new Promise(resolve => setImmediate(resolve));
    if (i < 2) assert.deepEqual(logs,[]);
  }
  assert.deepEqual(compiled,sources);
  assert.deepEqual(warm,sources.map((code,i) => [i+1,code]));
  assert.deepEqual([...webGpuObjects.shaders.keys()],[1,2,3]);
  assert.equal(webGpuObjects.shaderOk,2);
  assert.equal(webGpuObjects.shaderFail,1);
  assert.equal(self._wgFsSrc,undefined);
  assert.equal(self._wgVsSrc,undefined);
  assert.equal(logs.length,1);
  assert.match(logs[0],/first WGSL compile error .*L2:4 bad shader/);
  assert.doesNotMatch(logs[0],/invalid source body/);
});
