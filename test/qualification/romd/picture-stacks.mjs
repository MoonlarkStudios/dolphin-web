// SPDX-License-Identifier: GPL-2.0-or-later
import {cpuGroups,sampleWindow,symbol} from '../../guest-cpu.mjs';

const check = ok => { if (!ok) throw Error('Qualification failed at picture profile'); };
const count = n => Number.isSafeInteger(n) && n >= 0;
const top = m => [...m].sort((a,b) => b[1]-a[1] || a[0]-b[0]).slice(0,12);

// The clock reads bracket the observer reset. Keep only samples inside
// the window for every possible reset time. Profile samples use wall time.
// Preserve only fixed categories and public linked core symbol indices,
// never guest addresses, generated function names, URLs or stack strings.
export function pictureStacks({profile,symbols,scriptId},before,after,{ms,endMs}) {
  const width = Math.round(ms*1000), end = Math.round(endMs*1000);
  check(scriptId && count(before) && count(after) && before <= after &&
    after-before < width && 2*width <= end);
  const {samples,nodes,paths} = sampleWindow(profile,symbols,
    {ts:after+end-2*width},{ts:before+end},scriptId);
  function capture(stop) {
    const start = after+stop-width, limit = before+stop;
    const groups = Object.fromEntries(cpuGroups.map(k => [k,0]));
    const leaves = new Map(), frames = new Map();
    const add = (m,i) => m.set(i,(m.get(i) ?? 0)+1);
    let total = 0, idle = 0, program = 0, maxSilenceUs = 0, previous = start;
    for (const {id,time} of samples) {
      if (time < start || time >= limit) continue;
      maxSilenceUs = Math.max(maxSilenceUs,time-previous);
      previous = time;
      ++total;
      ++groups[paths.get(id).group];
      const leaf = nodes.get(id);
      if (leaf.callFrame.functionName === '(idle)') ++idle;
      if (leaf.callFrame.functionName === '(program)') ++program;
      const seen = new Set();
      for (let n=leaf;n;n=nodes.get(n.parent)) {
        if (n.callFrame.scriptId !== scriptId || !symbol(n,symbols)) continue;
        const i = Number(/^wasm-function\[(\d+)\]$/.exec(n.callFrame.functionName)[1]);
        if (n === leaf) add(leaves,i);
        seen.add(i);
      }
      for (const i of seen) add(frames,i);
    }
    check(total > 0);
    return {total,groups,idle,program,maxSilenceUs:Math.max(maxSilenceUs,limit-previous),
      leaves:top(leaves),frames:top(frames)};
  }
  return {resetUs:after-before,preceding:capture(end-width),gap:capture(end)};
}

export function validateStacks({stacks,ms,endMs,version}) {
  if (stacks === undefined) return;
  check(version === 3 && count(stacks?.resetUs) && stacks.resetUs < ms*1000 && 2*ms <= endMs);
  for (const s of [stacks.preceding,stacks.gap]) {
    check(count(s?.total) && s.total > 0 && count(s.idle) && count(s.program) &&
      s.idle+s.program <= s.total && count(s.maxSilenceUs) && s.maxSilenceUs <= Math.ceil(ms*1000) &&
      Object.keys(s.groups).length === cpuGroups.length && cpuGroups.every(k => count(s.groups[k])) &&
      cpuGroups.reduce((sum,k) => sum+s.groups[k],0) === s.total);
    for (const entries of [s.leaves,s.frames]) {
      const seen = new Set();
      check(Array.isArray(entries) && entries.length <= 12);
      for (const pair of entries) {
        check(Array.isArray(pair) && pair.length === 2 && count(pair[0]) && !seen.has(pair[0]) &&
          count(pair[1]) && pair[1] > 0 && pair[1] <= s.total);
        seen.add(pair[0]);
      }
    }
    check(s.leaves.reduce((sum,[,n]) => sum+n,0) <= s.total);
  }
}
