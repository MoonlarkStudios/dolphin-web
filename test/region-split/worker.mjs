// SPDX-License-Identifier: GPL-2.0-or-later
import {readFileSync} from 'node:fs';
import {digest} from '../../scripts/player-package.mjs';
import {splitSelection} from './selection.mjs';
import {physicalBodies, replaceOnce, splitTranslator} from './translator.mjs';

// This experiment replaces the archive and the translator on loopback.
// Both arms run the same worker. Never use these results to qualify a release.
export function splitWorker(routes, source, target, study) {
  const path = '/data/cores/dolphin-webgpu/devices/aot-orchestrator.js';
  const translator = Buffer.from(splitTranslator(readFileSync(routes.get(path), 'utf8'), target));
  const archive = readFileSync('libretro-build/region-split/dolphin-thread-wasm.data');
  source = replaceOnce(source, 'import {regionHeapOfBytes}',
    'import {assembleRegion, regionHeapOfBytes}');
  source = replaceOnce(source, 'const optimizer = new AotOptimizer({',
    `if (!core._DolphinWeb_AotTranslateSplitForTest || !assemble.chain || !(keyParts.codegenMask & (1 << 16)))
      throw Error('Missing split probe or fragment dispatch');
    const options = {...assemble, fragmentEntries:true};
    const splits = {expanded:0, trimmed:0, logical:0, physical:0, largestModule:0};
    const expand = ${physicalBodies};
    const optimizer = new AotOptimizer({`);
  source = replaceOnce(source,
    'assembleOptions:{...assemble, fragmentEntries:Boolean(keyParts.codegenMask & (1 << 16))},',
    `assembleOptions:options,
      assemble:claimed => assembleRegion(expand(claimed, splits), options).bytes,`);
  source = replaceOnce(source, 'functions:survey.finish(queue.snapshot(), done?.budgetRefused)',
    'functions:{...survey.finish(queue.snapshot(), done?.budgetRefused), splits}');
  if (study) source = applyStudy(source, study, digest(archive));
  return {source, archive, translator, path, digests:{
    probeArchiveSha256:digest(archive), probeTranslatorSha256:digest(translator)}};
}

// The private adapter only receives a validated plan, never a local path.
// Refuse a mismatched roster before the session enables region dispatch.
export function applyStudy(source, study, archive) {
  source = replaceOnce(source, 'const expand =',
    `const selection = (${splitSelection})(${JSON.stringify(study)}, '${archive}', discKey);
    const expand =`);
  source = replaceOnce(source, 'expand(claimed, splits)', 'expand(claimed, splits, selection.select(claimed))');
  source = replaceOnce(source, 'survey.observe(region.bytes);',
    'selection.admit(region); survey.observe(region.bytes);');
  source = replaceOnce(source, 'await optimizer.start({resume:false});',
    `await optimizer.start({resume:false});
      const selected = await selection.finish(queue.snapshot(), splits);
      if (selected.summary.mode === 'record') core.recordSplitPlan = selected.record;`);
  return replaceOnce(source, 'done?.budgetRefused), splits}',
    'done?.budgetRefused), splits, selection:selected.summary}');
}
