// SPDX-License-Identifier: GPL-2.0-or-later
import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
import {physicalBodies, splitTranslator} from './translator.mjs';
import {checkSplitCases} from '../region-split-cases.mjs';

export async function checkSplitOracle({core, source, upstream, mask, ...fixtures}) {
  const {bigEndian} = await upstream('tests/helpers/aot-core-equivalence.mjs');
  const {coreAssembleOptions} = await upstream('src/aot-orchestrator.js');
  const {claimEntries, assembleRegion} = await upstream('src/aot-region-module.js');
  const {regionHash} = await upstream('src/aot-plan.js');
  const {helperNames, assemble} = coreAssembleOptions(core.module);
  assert.ok(assemble.chain && (mask & (1 << 16)));
  assert.equal(typeof core.module._DolphinWeb_AotTranslateSplitForTest, 'function');
  const url = new URL('src/aot-orchestrator.js', source);
  const text = readFileSync(url, 'utf8').replaceAll('from "./', 'from "' + new URL('.', url).href);
  async function translate(entry, words, target) {
    core.load(entry, bigEndian(words));
    const ranges = [[entry, entry + words.length * 4]];
    const hash = regionHash(address => words[(address - entry) / 4], ranges);
    const code = splitTranslator(text, target);
    const {coreRegionTranslator} = await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'));
    const translator = coreRegionTranslator(core.module, {mask, helperNames});
    const [result] = await translator.translate([{entry, ranges, hash}]);
    assert.equal(result.reason, undefined);
    assert.equal(result.continuations?.length ?? 0, 0);
    return result.fragment;
  }
  const pack = (logical, policy) => {
    const claimed = claimEntries(logical);
    const bodies = physicalBodies(claimed, undefined, policy?.select(claimed));
    return assembleRegion(bodies, {...assemble, fragmentEntries:true}).bytes;
  };
  await checkSplitCases({core, upstream, ...fixtures, translate, pack});
}
