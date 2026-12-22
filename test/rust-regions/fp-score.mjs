// SPDX-License-Identifier: GPL-2.0-or-later
// Each trial compares exactly one optimization with its own native and
// browser controls. Use the original profiles only to describe coverage.
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {isDeepStrictEqual} from 'node:util';
import {load} from '../desktop/machine/compare.mjs';
import {browserWeights} from '../desktop/machine/weights.mjs';
import {compareGuest} from '../guest.mjs';
import {checkStudy} from './fallback-study.mjs';

function coverage(dir,controls,scene,plan) {
  const {row,guest,profile} = load(controls,'browser',scene);
  browserWeights(profile,guest.thread);
  const probe = JSON.parse(readFileSync(join(dir,scene+'-1-Q.json'))).result;
  const p = probe.preparation.prepared, a = row.result.preparation.prepared;
  if (row.inputs !== plan.perScene[scene] || row.cpus !== plan.cpus ||
      !isDeepStrictEqual(row.siblings,plan.siblings) || row.result.browser !== probe.browser ||
      !['planDigest','entries','modules','total','compiled','deferred'].every(k => p[k] === a[k]) ||
      !isDeepStrictEqual(p.regionCompiler,a.regionCompiler))
    throw Error('Different FP opportunity profile');
  compareGuest(guest,probe.guest);
  const roster = new Map(probe.outlineCounts.owners.map(b=>[b.name,b]));
  let matched = 0, all = 0, started = 0, used = 0;
  for (const b of profile.bodies) {
    const owner = roster.get(b.name);
    if (!owner) continue;
    if (b.wasmBytes !== owner.bytes) throw Error('Mismatched FP body size');
    ++matched;
    const percent = 100*b.ms/guest.thread.all.cpuMs;
    all += percent;
    if (owner.entries) started += percent;
    if (owner.calls) used += percent;
  }
  return {matched,all,started,used};
}

export function fpResults(dir,controls) {
  const rows = checkStudy(dir);
  const plan = JSON.parse(readFileSync(join(dir,'suite.json')));
  if (!['fp','compose'].includes(plan.plan)) throw Error('Expected an FP outline ledger');
  const original = plan.plan === 'fp';
  return [...(original ? 'DABEC' : 'DA')].map(scene => {
    const sample = (id,n) => rows.find(t => t.id === id && t.scene === scene && t.pass === n);
    const compare = (n,cpp) => {
      const base = sample(cpp?'A':'D',n), fp = sample(cpp?'F':'T',n), native = sample('N',n);
      if (!(fp.code < base.code)) throw Error('Missing module reduction');
      return {base,fp,native,baseRatio:base.cpu/native.cpu,fpRatio:fp.cpu/native.cpu,
        change:100*(fp.cpu/base.cpu-1)};
    };
    const trials = [1,2].map(n=>compare(n,original));
    function composition() {
      const outline = id => JSON.parse(readFileSync(join(dir,scene+'-1-'+id+'.json')))
        .result.preparation.prepared.outline;
      const sameSelection = isDeepStrictEqual(outline('Q'),outline('R'));
      const cpp = [1,2].map(n=>compare(n,true));
      const interaction = trials.map(({base,fp},i)=>100*((fp.cpu-base.cpu)-
        (cpp[i].fp.cpu-cpp[i].base.cpu))/cpp[i].base.cpu);
      return {cpp,sameSelection,interaction,fp:sample('Q',1),mixed:sample('R',1)};
    }
    return {scene,trials,probe:sample(original?'Q':'P',1),
      ...(!original && composition()),
      ...(original && controls && {coverage:coverage(dir,controls,scene,plan)})};
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (![3,4].includes(process.argv.length)) throw Error('Expected FP_LEDGER [ORIGINAL_PROFILES]');
  console.log(JSON.stringify(fpResults(...process.argv.slice(2))));
}
