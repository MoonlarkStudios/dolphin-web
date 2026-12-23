// SPDX-License-Identifier: GPL-2.0-or-later
import {readFileSync} from 'node:fs';
import {splitWorker} from './region-split/worker.mjs';
import {core, digest} from '../scripts/player-package.mjs';

// Zero is the instrumented control. Larger values would be silently
// clamped by the pinned translator's 96,000-byte continuation budget.
export function functionTarget(value, name = 'ENDURANCE_FUNCTION_BYTES') {
  if (value === undefined) return;
  if (typeof value !== 'string' || !/^(0|[1-9]\d{0,4})$/.test(value) || Number(value) > 96000)
    throw Error(name + ' must be an integer from 0 to 96000');
  return Number(value);
}

// Serialized into the loopback module. Read only the lengths of bodies
// admitted to the queue. Never retain code, identifiers or guest addresses.
export function bodySurvey(target) {
  let modules = 0, codeBytes = 0, dispatcherMax = 0;
  const sizes = [];
  function observe(bytes) {
    let pos = 8; // Wasm header. The producer is the pinned region assembler.
    let end = bytes.length;
    function uint() {
      let value = 0;
      for (let shift = 0; shift <= 28; shift += 7) {
        if (pos >= end) throw Error('Truncated region length');
        const byte = bytes[pos++];
        if (shift === 28 && byte > 15) throw Error('Invalid region length');
        value += (byte & 127) * 2 ** shift;
        if (byte < 128) return value;
      }
    }
    while (pos < end) {
      const section = bytes[pos++];
      const length = uint();
      if (pos + length > end) throw Error('Truncated region section');
      if (section !== 10) {
        pos += length;
        continue;
      }
      // Two dispatchers and the chain stub precede the guest fragments.
      end = pos + length;
      const count = uint();
      if (count < 4) throw Error('Missing region fragments');
      for (let i = 0; i < count; ++i) {
        const size = uint();
        if (!size || pos + size > end) throw Error('Invalid region body');
        if (i < 2) dispatcherMax = Math.max(dispatcherMax, size);
        if (i >= 3) sizes.push(size);
        pos += size;
      }
      if (pos !== end) throw Error('Unexpected region code layout');
      ++modules;
      codeBytes += bytes.length;
      return;
    }
    throw Error('Missing region code');
  }

  function finish(queue, budgetRefused) {
    if (!sizes.length || modules !== queue.modules || codeBytes !== queue.codeBytes ||
        !Number.isSafeInteger(budgetRefused) || budgetRefused < 0)
      throw Error('Incomplete region function survey');
    sizes.sort((a, b) => a - b);
    return {target, budgetRefused, dispatcherMax, fragments:sizes.length,
      p95:sizes[Math.ceil(sizes.length * 0.95) - 1], max:sizes.at(-1),
      aboveTarget:target ? sizes.filter(size => size > target).length : null};
  }
  return {observe, finish};
}

// Prepare the diagnostic before starting the server. Keep the package on
// disk intact. A trial identifies both the input manifest and the one
// changed response. Refuse a different adapter instead of guessing hooks.
export function functionTrial(routes, target, split = false, study) {
  if (target === undefined) return;
  if (functionTarget(String(target)) !== target) throw Error('Invalid function target');
  const path = '/data/cores/dolphin-webgpu/regions.js';
  const input = readFileSync(routes.get(path));
  if (!input.equals(readFileSync(new URL('../browser/regions.js', import.meta.url))))
    throw Error('Function trial requires the matching region adapter');
  let source = input.toString();
  function replace(anchor, change) {
    if (source.split(anchor).length !== 2) throw Error('Unexpected region adapter');
    source = source.replace(anchor, () => change);
  }
  // Splitting during native emission must keep upstream JS retry policy
  // unchanged. Separate its code identity from the capped retry experiment.
  // Distinguish policies on the same translated fragments. Formation
  // is an integer salt in regionModuleKey. The full digest is recorded
  // separately and this test adapter never reads cached code.
  const studyKey = study && digest(Buffer.from(JSON.stringify([target, study])));
  const identity = studyKey ? 'formation:' + (2**48 + parseInt(studyKey.slice(0, 12), 16)) :
    split && target ? 'formation:' + (0x62000000 + target) : 'functionCap:' + target;
  replace('const translator = coreRegionTranslator(core, {',
    `const survey = (${bodySurvey})(${target});
    const translator = coreRegionTranslator(core, {
      functionCap:${split ? 0 : target},`);
  // The historical function-cap controls use the original C++ translator.
  // A trial changes generated code, so it never reads or saves modules.
  replace('const stats = {policy:false,','loadCompiler = undefined; createStore = undefined; const stats = {policy:false,');
  replace('discKey, keyParts, translator:source,',
    `discKey, keyParts:{...keyParts, ${identity}}, translator:source,`);
  replace('warmup.offer(region.bytes);','warmup.offer(region.bytes); survey.observe(region.bytes);');
  replace('totals:{...queue.snapshot(),',
    'totals:{...queue.snapshot(), functions:survey.finish(queue.snapshot(), done?.budgetRefused),');
  const worker = split && splitWorker(routes, source, target, study);
  const body = Buffer.from(worker ? worker.source : source);
  const replacements = new Map([[path, body]]);
  if (worker) {
    replacements.set('/' + core, worker.archive);
    replacements.set(worker.path, worker.translator);
  }
  return {sha256:digest(body), digests:study ? {...worker.digests, studyKey} : worker?.digests,
    transform:(route, bytes) => replacements.get(route) ?? bytes};
}
