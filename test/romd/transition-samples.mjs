// SPDX-License-Identifier: GPL-2.0-or-later
import {sampleWindow} from '../guest-cpu.mjs';

export function transitionClock(marks,{start,finish},{from,to}) {
  function mark(side) {
    const found = marks.filter(m => m.name === 'dolphin.transition.' + side);
    if (found.length !== 1 || ![found[0].pid,found[0].tid,found[0].ts].every(Number.isSafeInteger))
      throw Error('Missing or ambiguous transition mark');
    return found[0];
  }
  const first = mark('start'), last = mark('finish');
  const span = last.ts - first.ts;
  const driftMs = Math.abs(span / 1000 - (finish - start));
  if (first.pid !== last.pid || first.tid !== last.tid || !Number.isSafeInteger(span) || span <= 0 ||
      ![start,finish,from,to].every(Number.isFinite) ||
      !(start <= from && from < to && to <= finish) || driftMs > 1)
    throw Error('Inconsistent transition clocks');
  // Only the page marks link epoch milliseconds to Chromium monotonic
  // microseconds. Convert relative offsets to preserve sub-ms precision.
  const at = ms => first.ts + (ms - start) / (finish - start) * span;
  const begin = at(from), end = at(to);
  if (!(begin < end)) throw Error('Invalid transition interval');
  return {first,last,driftMs,begin,end};
}

// Publish only indices resolved against the matching core's symbol map.
// Omit template expansions, paths, hashes and argument lists.
function ranked(counts,symbols) {
  return [...counts].sort(([a,n],[b,m]) => m-n || a-b).slice(0,8).map(([index,samples]) => {
    const name = symbols.get(index).split('(',1)[0];
    const simple = name.length <= 72 && /^[A-Za-z_]\w*(?:::[A-Za-z_]\w*)*$/.test(name) &&
      !/[a-f\d]{8}/i.test(name);
    return {index,...(simple && {name}),samples};
  });
}

const round = value => Math.round(value * 1000) / 1000;

// V8 samples wall time, including waits. A guest loop must be identifiable
// across the trace but may be entirely absent during the stalled VI.
export function transitionSamples({profile,scriptId,symbols},marks,anchors,bounds,work) {
  if (typeof scriptId !== 'string' || !scriptId) throw Error('Missing guest worker script');
  const {first,last,driftMs,begin,end} = transitionClock(marks,anchors,bounds);
  const {nodes,paths,samples} = sampleWindow(profile,symbols,first,last,scriptId);
  // beginGuestCpu requests 1 ms sampling. Reject a badly undersampled trace
  // while keeping holes in the selected interval visible in the report.
  if (samples.length < Math.max(2,(last.ts - first.ts) / 10_000))
    throw Error('Insufficient transition samples');

  const leaves = new Map(), callers = new Map();
  const groups = {generated:0,idle:0,unknown:0};
  function countCore(map,node) {
    if (node.callFrame.scriptId !== scriptId) return false;
    const index = Number(/^wasm-function\[(\d+)\]$/.exec(node.callFrame.functionName)?.[1]);
    if (!Number.isSafeInteger(index) || !symbols.has(index)) return false;
    map.set(index,(map.get(index) ?? 0) + 1);
    return true;
  }

  let count = 0, previous = begin, longest = 0;
  for (const {time,id} of samples) {
    if (time < begin || time >= end) continue;
    ++count;
    longest = Math.max(longest,time-previous);
    previous = time;
    const node = nodes.get(id), path = paths.get(id);
    const {functionName,scriptId:script} = node.callFrame;
    let group = path.group;
    if (script === '0' && functionName === '(idle)') group = 'idle';
    else if (script === '0' && functionName === '(program)') group = 'program';
    else if (script === '0' && functionName === '(garbage collector)') group = 'garbageCollector';
    else if (path.loop && !path.scope && script && script !== scriptId &&
        /^r[\da-f]{8}_(?:dispatch|inner|exit|f[\da-f]{8})$/.test(functionName)) group = 'generated';
    groups[group] = (groups[group] ?? 0) + 1;
    countCore(leaves,node);
    // One nearest enclosing core frame per stack, including for JS and
    // generated leaves. These counts overlap the exclusive leaf counts.
    let parent = nodes.get(node.parent);
    while (parent && !countCore(callers,parent)) parent = nodes.get(parent.parent);
  }
  const durationMs = bounds.to - bounds.from;
  const maxSampleGapMs = Math.max(longest,end-previous) / (end-begin) * durationMs;
  return {driftMs:round(driftMs),durationMs:round(durationMs),traceSamples:samples.length,
    samples:count,maxSampleGapMs:round(maxSampleGapMs),groups,
    ...(work && {scheduler:work(begin,end)}),
    coreLeaves:ranked(leaves,symbols),coreCallers:ranked(callers,symbols)};
}
