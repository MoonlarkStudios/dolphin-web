// SPDX-License-Identifier: GPL-2.0-or-later
// Local only. Pin one outbound edge and its return from two independent
// observations. This is a profitability screen. Every call is guarded.
import {createHash} from 'node:crypto';
import {writeFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {load, paired} from './compare.mjs';
import {returnEdge} from './return-edge.mjs';

export function callRecipe(pair, probes, from, to) {
  if (probes.length !== 2 || probes[0].row.code === probes[1].row.code)
    throw Error('Expected two independent probes');
  for (const probe of probes) {
    const edge = returnEdge(pair, probe, from, to);
    if (!edge.differentModules || edge.percent < 95 || !edge.returns ||
        edge.returns.flat < 0.95*edge.matched || edge.matched < 1000)
      throw Error('Insufficient evidence for cross-module specialization');
  }
  const {inputs, cpus, siblings} = pair.source;
  const owners = [from,to].map(rank => {
    const {entry, entries, ops} = pair.rows.find(r => r.rank === rank).body;
    const first = (entries[1] - entry) / 4;
    if (!Number.isInteger(first) || first <= 0 || first >= ops.length ||
        ops.some(([pc], i) => pc !== entry + 4*i)) throw Error('Non-contiguous specialization');
    const lengths = [first, ops.length-first];
    const digest = createHash('sha256').update(JSON.stringify(ops)).digest('hex');
    return {entry, entries, lengths, digest};
  });
  return {inputs, cpus, siblings, owners};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [native, browser, a, b, scene, from, to, out] = process.argv.slice(2);
  if (process.argv.length !== 10 || !/^[A-E]$/.test(scene) || ![from,to].every(n => /^[1-9]\d*$/.test(n)))
    throw Error('Expected NATIVE BROWSER PROBE1 PROBE2 SCENE FROM TO NEW_PRIVATE_FILE');
  const pair = paired(native, browser, scene);
  const probes = [a,b].map(dir => load(dir, 'multi', scene));
  const recipe = callRecipe(pair, probes, Number(from), Number(to));
  writeFileSync(out, JSON.stringify(recipe), {mode:0o600, flag:'wx'});
}
