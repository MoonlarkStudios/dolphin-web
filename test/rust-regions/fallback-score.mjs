// SPDX-License-Identifier: GPL-2.0-or-later
// Never reuse a prior campaign as the control for a change in layout.
import {pathToFileURL} from 'node:url';
import {checkStudy} from './fallback-study.mjs';

const median = a => {
  if (!a.length || !a.every(Number.isFinite)) throw Error('Invalid fallback observation');
  const sorted = a.toSorted((x,y) => x-y);
  return (sorted[(a.length-1)>>1] + sorted[a.length>>1])/2;
};
const arms = [...'ABCDH'];
const contrasts = ['BA','CA','DC','DA','HA','DH','CH'];
const values = ['prep','install','code','bytes','installed','warmed','compile','warm',
  'runtimeCompiles','runtimeCompileMs','rssMiB','renderers','p99','max','slow','drops','audio','warmup','rendererCpu'];
const summarize = a => ({median:median(a), min:Math.min(...a), max:Math.max(...a)});
const map = (keys, fn) => Object.fromEntries(keys.map(k => [k,fn(k)]));

export function scoreFallback(rows, repeat = false) {
  const scenes = [...(repeat ? 'D' : 'DABEC')];
  if (rows.length !== 13*scenes.length) throw Error('Incomplete comparison');
  const pairs = [], reports = [];
  for (const scene of scenes) {
    const probe = rows.filter(t => t.scene === scene && t.id === 'P');
    if (probe.length !== 1 || probe[0].pass !== 1) throw Error('Missing fallback probe');
    const groups = [1,2].map(pass => {
      const group = rows.filter(r => r.scene === scene && r.pass === pass && r.id !== 'P');
      const g = Object.fromEntries(group.map(r => [r.id,r]));
      if (group.length !== 6 || ![...arms,'N'].every(id => g[id]?.cpu > 0 && Number.isFinite(g[id].cpu)))
        throw Error('Missing fallback timing cell');
      pairs.push(g);
      return g;
    });
    const [a,b] = groups;
    reports.push({scene, cpu:map([...arms,'N'], id => groups.map(g => g[id].cpu)),
      ratio:map(arms,id => median(groups.map(g => g[id].cpu/g.N.cpu))),
      change:map(contrasts, ([x,y]) => groups.map(g => 100*(g[x].cpu/g[y].cpu-1))),
      drift:100*(b.A.cpu/a.A.cpu-1), probe:probe[0]});
  }
  // In each row C-A and D-C sum exactly to D-A when expressed in
  // percentage points of A. Means preserve this identity, medians do not.
  const points = ([x,y]) => pairs.map(g => 100*(g[x].cpu-g[y].cpu)/g.A.cpu);
  return {reports, ratios:map(arms,id => median(reports.map(r => r.ratio[id]))),
    relative:map(contrasts, key => {
      const changes = reports.flatMap(r => r.change[key]);
      return {...summarize(changes), lower:changes.filter(n => n < 0).length};
    }),
    meanPointsOfA:map(contrasts, key => points(key).reduce((a,b)=>a+b)/pairs.length),
    sameFresh:arms.every(id => pairs.every(g => g.A.fresh === g[id].fresh)),
    costs:map(arms,id => ({
      speed:summarize(pairs.map(g => g[id].speed)),
      observed:map(values,k => summarize(pairs.map(g => g[id][k]))),
      changeVsA:map(values,k => summarize(pairs.map(g => g[id][k]-g.A[k])))
    }))};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [out,opt] = process.argv.slice(2);
  if (!out || process.argv.length > 4 || (opt && opt !== '--repeat-d'))
    throw Error('Expected STUDY_DIR [--repeat-d]');
  console.log(JSON.stringify(scoreFallback(checkStudy(out),Boolean(opt))));
}
