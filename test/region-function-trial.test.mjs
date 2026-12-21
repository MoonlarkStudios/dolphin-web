// SPDX-License-Identifier: GPL-2.0-or-later
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {digest} from '../scripts/player-package.mjs';
import {options} from './endurance.mjs';
import {bodySurvey, functionTrial} from './region-function-trial.mjs';

test('a measured control is distinct from regular playback and keeps region dispatch enabled', () => {
  const env = {GAMECUBE_DISC:'disc.iso', GAMECUBE_STATE:'save', ENDURANCE_BUNDLE:'package'};
  assert.equal(options(env).functionBytes, undefined);
  assert.equal(functionTrial(new Map(), undefined), undefined);
  for (const value of ['0','1','24000','96000'])
    assert.equal(options({...env, ENDURANCE_FUNCTION_BYTES:value}).functionBytes, Number(value));
  for (const value of ['',' 1','00','-1','1.5','1e4','96001','Infinity','x'])
    assert.throws(() => options({...env, ENDURANCE_FUNCTION_BYTES:value}), /FUNCTION_BYTES/);
  for (const setting of ['0','1'])
    assert.throws(() => options({...env, ENDURANCE_FUNCTION_BYTES:'0', ENDURANCE_RESTORE_REGIONS:setting,
      ENDURANCE_RESTORE_PROFILE:'1', ENDURANCE_AUDIO_TRACE:'fields'}), /normal region dispatch/);
});

test('the loopback trial changes only the matching adapter and keys translation by the same target', () => {
  const path = '/data/cores/dolphin-webgpu/regions.js';
  const adapter = new URL('../browser/regions.js', import.meta.url);
  const routes = new Map([[path, adapter]]);
  const source = readFileSync(adapter);
  const control = functionTrial(routes, 0);
  const trial = functionTrial(routes, 24000);
  assert.notEqual(control.sha256, trial.sha256);
  assert.equal(trial.transform('/other/regions.js', source), source);
  for (const [variant, target] of [[control, 0], [trial, 24000]]) {
    const result = variant.transform(path, source);
    assert.equal(digest(result), variant.sha256);
    assert.ok(result.includes(`coreRegionTranslator(core, {
      functionCap:${target},`));
    assert.ok(result.includes(`keyParts:{...keyParts, functionCap:${target}}`));
    assert.ok(result.includes('loadCompiler = undefined;'));
    assert.match(result.toString(),/if \(queue.push\(region, bases\)\) \{\s+compiler\?\.queued\(region.bytes\);\s+warmup.offer\(region.bytes\); survey.observe\(region.bytes\);\s+\}/);
  }
  assert.deepEqual(readFileSync(adapter), source);
  assert.throws(() => functionTrial(new Map([[path, new URL(import.meta.url)]]), 0),
    /matching region adapter/);
});

// Only the length prefixes matter here. The survey skips payloads and
// leaves Wasm validation to the normal execution path.
const header = [0,97,115,109,1,0,0,0];
function moduleBytes(...sizes) {
  const length = n => n < 128 ? [n] : [n % 128 + 128, Math.floor(n / 128)];
  const code = [sizes.length, ...sizes.flatMap(size => [...length(size), ...Array(size).fill(0)])];
  return Uint8Array.from([...header, 0,2,1,65, 10,...length(code.length),...code, 0,1,0]);
}

test('measure admitted fragments separately from dispatchers and the exit stub', () => {
  const a = moduleBytes(305, 299, 400, 9, 10, 129);
  const b = moduleBytes(301, 12, 4, ...Array(17).fill(10));
  const queue = {modules:2, codeBytes:a.length + b.length};
  for (const target of [0,10]) {
    const survey = bodySurvey(target);
    survey.observe(a);
    assert.throws(() => survey.finish(queue, 0), /Incomplete/);
    survey.observe(b);
    assert.throws(() => survey.finish({...queue, codeBytes:queue.codeBytes - 1}, 0), /Incomplete/);
    assert.throws(() => survey.finish(queue), /Incomplete/);
    assert.deepEqual(survey.finish(queue, 3), {target, dispatcherMax:305, budgetRefused:3,
      fragments:20, p95:10, max:129, aboveTarget:target ? 1 : null});
  }
});

test('reject missing bodies, truncated lengths and drift in the code section', () => {
  for (const body of [[], [10], [10,128], [10,128,128,128,128,16],
    [10,30,4], [10,1,3], [10,1,4], [10,2,4,0], [10,2,4,100], [10,10,4,1,0,1,0,1,0,1,0,0]])
    assert.throws(() => bodySurvey(0).observe(Uint8Array.from([...header,...body])), /region/);
});
