// SPDX-License-Identifier: GPL-2.0-or-later
// Resolve one public owner from matched, retained five-pass captures.
// Never put source words, owner labels or addresses into the score.
import {createHash} from 'node:crypto';
import {checkModules,load} from '../desktop/machine/compare.mjs';
import {verifyRow} from '../desktop/machine/placement-replay.mjs';
import {placementBlocks} from '../desktop/machine/placement-blocks.mjs';
import {pairedKernel} from '../desktop/machine/weights.mjs';

export function selectPublicPair(dir,scene,reference,stamp) {
  const control = load(dir,'browser',scene), probe = load(dir,'transfer',scene);
  stamp ??= control.row.placement.build;
  for (const run of [control,probe]) verifyRow(reference,'D',run,stamp);
  placementBlocks(control,probe);
  checkModules(control);
  const found = control.profile.bodies.filter(b => b.entries.length === 1 && pairedKernel(b.ops));
  if (found.length !== 1 || !found[0].digest) throw Error('Expected one retained paired kernel');
  const [target] = found;
  const {entry,entries,ops} = target;
  if (entries[0] !== entry || entry < 0x80000000 || entry+ops.length*4 > 0x81800000 ||
      !ops.every(([pc],i) => pc === entry+4*i)) throw Error('Invalid paired source');
  const words = ops.map(([,word]) => word);
  const source = createHash('sha256').update(Uint32Array.from(words)).digest('hex');
  return {control,target,words,recipe:{entry,source},stamp};
}
