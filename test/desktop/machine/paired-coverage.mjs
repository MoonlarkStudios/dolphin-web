// SPDX-License-Identifier: GPL-2.0-or-later
// Apply the Rust decoder to verified snapshots. No guest state is available
// here, so the result is an eligibility ceiling, never a guard hit rate.
import {guardCompiler} from '../../../compiler/tests/paired-guard.mjs';
import {paired} from './compare.mjs';
import {pairedKernel} from './weights.mjs';

const [native, browser] = process.argv.slice(2);
const compile = guardCompiler();
for (const scene of 'DABEC') {
  const {rows, total} = paired(native, browser, scene);
  let eligible = 0, ms = 0;
  const examples = [];
  for (const {body, rank, browser:cost} of rows) {
    if (!body.ops || body.entries.length !== 1 ||
        body.ops.some(([pc], i) => pc !== body.entry + i*4)) continue;
    const plan = compile(body.ops.map(([,word]) => word));
    if (!plan) continue;
    if (pairedKernel(body.ops)) {
      const {accesses, ranges, paired, arithmetic, bytes} = plan;
      examples.push({rank, accesses, ranges, paired, arithmetic, predicateBytes:bytes.length});
    }
    ++eligible;
    ms += cost;
  }
  console.log(JSON.stringify({scene, eligible, cpuPercent:100*ms/total, examples}));
}
