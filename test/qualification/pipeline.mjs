// SPDX-License-Identifier: GPL-2.0-or-later
// Match source VI identities across the core rings. Worker submissions
// in the approved player have no source ID. Compare their time interval
// with both rings without assigning any individual submission to a swap.
import {validateStacks} from './romd/picture-stacks.mjs';
import {validateCompiler} from './romd/picture-compiler.mjs';
const count = n => Number.isSafeInteger(n) && n >= 0;
const check = ok => { if (!ok) throw Error('Qualification failed at picture interval'); };
const time = n => Number.isFinite(n) && n >= 0 && n <= Number.MAX_SAFE_INTEGER;
const fields = ['cpuSleepUs','gpuWorkUs','flushWaitUs','consumerWaitUs','guestTicks','presentSleepUs',
  'textures','decodeUs','uploadUs','shaders','pipelines','pipelineUs','glslangUs','nagaUs'];
const workKeys = [null,[],fields,[...fields,'discReads','discReadUs','discWaits','discWaitUs','efbWaitUs']];

// Remove absolute clocks before the records leave the frame. Only the
// reduced interval summary is written to the local qualification file.
export function readTimeline() {
  const {start} = window.dolphinRings;
  const when = t => (t-window.performance.timeOrigin)-start;
  const copies = window.dolphinCopies.read();
  const rings = window.dolphinRings.read();
  for (const row of copies) {
    row.from = when(row.from);
    row.to = when(row.to);
  }
  for (const rows of [rings.vi,rings.swaps]) {
    for (const row of rows) row.at = when(row.at);
  }
  return {...rings,copies};
}

function interval(report) {
  const {worker:w,elapsedMs} = report;
  const {maxMs,maxEndMs} = w?.fresh ?? {};
  check(w?.longest && w.invalidFrames === 0 && !report.resets && !report.hidden &&
    !report.fenceFailures && time(maxMs) && maxMs > 0 && time(maxEndMs) && maxMs <= maxEndMs &&
    time(elapsedMs) && maxEndMs <= elapsedMs);
  return {from:maxEndMs-maxMs,to:maxEndMs,ms:maxMs};
}

function validateClock(rows,elapsedMs,from,to) {
  check(Array.isArray(rows) && rows.length > 1 && rows.length <= 8192);
  let prior;
  for (const row of rows) {
    check(count(row.id) && row.id <= 0xffffffff && Number.isFinite(row.at) &&
      (!prior || (row.at >= prior.at && row.id === prior.id+1)));
    prior = row;
  }
  // Allow a pre-roll and a small tail from the final fence and read.
  // Reject an unrelated clock even if the two core rings agree.
  // A pull is timestamped before ViSwap and committed afterwards. An
  // outstanding tail can still be invisible at the last CPU fence.
  // Require an event on both sides before interpreting any silence.
  check(rows[0].at >= -10000 && rows.at(-1).at <= elapsedMs+10000 &&
    rows[0].at <= from && rows.at(-1).at > to);
}

// Copy counters advance on a command, before it completes. A sample
// brackets the time at which the value was observed. Bound commands
// in (from,to] without assuming an even rate between samples.
function bounds(samples,from,to,keys) {
  check(Array.isArray(samples) && samples.length <= 4096);
  let outerStart, outerEnd, innerStart, innerEnd, prior;
  for (const s of samples) {
    check(Number.isFinite(s.from) && Number.isFinite(s.to) && s.from <= s.to && count(s.copies) &&
      (!prior || (prior.to <= s.from && prior.copies <= s.copies)));
    // Reject a discontinuity, including a wrapped counter, in this
    // short diagnostic. Retain only the named fields.
    check(keys.every(k => time(s.work?.[k]) && (!prior || prior.work[k] <= s.work[k])));
    if (s.to <= from) outerStart = s;
    if (s.from >= to) outerEnd ??= s;
    if (s.from >= from && s.to <= to) {
      innerStart ??= s;
      innerEnd = s;
    }
    prior = s;
  }
  if (!outerStart || !outerEnd) return null;
  const work = outerStart.work && Object.fromEntries(keys.map(k => [k,[
    innerStart ? innerEnd.work[k]-innerStart.work[k] : 0,outerEnd.work[k]-outerStart.work[k]]]));
  return {min:innerStart ? innerEnd.copies-innerStart.copies : 0,...(work && {work}),
    max:outerEnd.copies-outerStart.copies,
    innerMs:innerStart ? Math.max(0,innerEnd.from-innerStart.to) : 0,
    outerMs:outerEnd.to-outerStart.from};
}

// Run only during a local diagnostic. Keep the task clock in Node.
// The browser reset happens inside the round trip [before,after].
// Cover that entire uncertainty interval in every timing bound.
export function taskTrace(read,before,after,now = () => performance.now()) {
  check(time(before) && time(after) && before <= after);
  const points = [];
  function sample() {
    const from = now()-after, cpu = read(), to = now()-before;
    if (points.length <= 4096) points.push({from,to,cpu});
  }
  sample();
  const timer = setInterval(sample,20);
  return {stop:() => clearInterval(timer),finish() {
    clearInterval(timer);
    sample();
    return {points,uncertaintyMs:after-before};
  }};
}

export function taskRange(trace,from,to) {
  if (!trace) return null;
  const {points,uncertaintyMs} = trace;
  check(time(uncertaintyMs) && points.length <= 4096);
  let prior, left, right, first, last;
  for (const s of points) {
    if (s.cpu === null) return null;
    check(time(s.cpu) && time(s.from) && time(s.to) && s.from <= s.to &&
      (!prior || (s.from >= prior.from && s.to >= prior.to && s.cpu >= prior.cpu)));
    if (s.to <= from) left = s;
    if (s.from >= to) right ??= s;
    if (s.from >= from && s.to <= to) {
      first ??= s;
      last = s;
    }
    prior = s;
  }
  if (!left || !right || !first) return null;
  return {minMs:last.cpu-first.cpu,maxMs:right.cpu-left.cpu,uncertaintyMs};
}

export function pictureInterval({vi,swaps,copies},report,cpu) {
  const {from,to,ms} = interval(report);
  validateClock(vi,report.elapsedMs,from,to);
  validateClock(swaps,report.elapsedMs,from,to);
  const sources = new Map(vi.map(row => [row.id,row.at]));
  const known = n => n === null || (count(n) && n < 0xffffffff);
  const inside = row => row.at > from && row.at <= to;
  let matched = 0;
  for (const s of swaps) {
    check(typeof s.fresh === 'boolean' && typeof s.held === 'boolean' &&
      (!s.held || (!s.fresh && s.behind > 0)) && known(s.behind) && known(s.bytes));
    if (sources.has(s.id)) {
      check(s.at >= sources.get(s.id));
      ++matched;
    } else {
      // Only a pre-roll swap may precede the first recorded VI.
      check(s.id < vi[0].id && s.at < 0);
    }
  }
  check(matched > 0);
  // Leading and trailing silence inside this one interval is relevant,
  // even when the ring has no events at all there.
  function stage(rows) {
    if (!rows.length) return {count:0,silentMs:ms};
    let last = from, longest = 0;
    for (const {at} of rows) {
      longest = Math.max(longest,at-last);
      last = at;
    }
    return {count:rows.length,silentMs:Math.min(ms,Math.max(longest,to-last))};
  }
  const outputs = vi.filter(inside);
  const pulls = swaps.filter(inside);
  const fresh = pulls.filter(s => s.fresh);
  let unknown = 0, delayed = 0, held = 0, maxLagMs = null;
  for (const s of pulls) {
    if (s.held) ++held;
    if (s.behind === null) ++unknown;
    else if (s.behind > 0) ++delayed;
    maxLagMs = Math.max(maxLagMs ?? 0,s.at-sources.get(s.id));
  }
  const work = copies[0]?.work;
  const version = !work ? 1 : Object.hasOwn(work,'discReads') ? 3 : 2;
  check(!cpu || version === 3);
  function measure(start,end) {
    const result = bounds(copies,start,end,workKeys[version]);
    if (result && version === 3) result.cpu = taskRange(cpu,start,end);
    return result;
  }
  return {version,ms,endMs:to,vi:stage(outputs),swaps:stage(pulls),fresh:stage(fresh),
    ...(version >= 2 && {preceding:from >= ms ? measure(from-ms,from) : null}),
    held,unknown,delayed,maxLagMs,copies:measure(from,to)};
}

export function validatePictureInterval(row) {
  const p = row.pipeline;
  const {to,ms} = interval(row.report);
  check(row.variant === 'release' && row.version === '4.2.3-5' && row.level === 'compatibility' &&
    row.identity === 'aabeb402a0ca2abd674d72cbea6dad64fde9806522116ff2baeda6162e14d7f6' &&
    row.diagnostics === true && row.motionEnabled === false && !row.steering &&
    row.profile === 'reference' && row.position >= 0 && row.seconds === 30 &&
    [1,2,3].includes(p?.version) && p.ms === ms && p.endMs === to);
  const keys = workKeys[p.version];
  validateStacks(p);
  // The trace is keyed by the guest task found before restore. Retain
  // it only if the held task clock remained readable through the fence.
  if (p.compiler !== undefined)
    check(row.clockIssue === null && time(row.cpuMs) && row.cpuMs > 0);
  validateCompiler(p);
  if (p.compilation !== undefined)
    check(p.compiler && ['default','eager'].includes(p.compilation) &&
      p.compiler.gap.lazyOverlapUs === 0 && p.compiler.preceding.lazyOverlapUs === 0);
  for (const c of p.version >= 2 ? [p.copies,p.preceding] : [p.copies]) {
    if (c === null) continue;
    check(count(c?.min) && count(c.max) && c.min <= c.max && time(c.innerMs) &&
      c.innerMs <= ms+1e-6 && time(c.outerMs) && c.outerMs+1e-6 >= ms);
    if (p.version === 3 && c.cpu !== null)
      check(time(c.cpu?.minMs) && time(c.cpu.maxMs) && c.cpu.minMs <= c.cpu.maxMs && time(c.cpu.uncertaintyMs));
    if (p.version < 3) check(c.cpu === undefined);
    if (p.version >= 2) check(c.work && Object.keys(c.work).length === keys.length &&
      keys.every(k => {
        const range = c.work[k];
        return Array.isArray(range) && range.length === 2 && time(range[0]) && time(range[1]) &&
          range[0] <= range[1];
      }));
    else check(c.work === undefined);
  }
  for (const s of [p.vi,p.swaps,p.fresh])
    check(count(s?.count) && s.count <= 8192 && time(s.silentMs) && s.silentMs <= ms &&
      s.silentMs+1e-6 >= ms/(s.count+1) && (s.count || s.silentMs === ms));
  check(p.swaps.silentMs <= p.fresh.silentMs &&
    [p.held,p.unknown,p.delayed].every(count) && p.held+p.fresh.count <= p.swaps.count &&
    p.held <= p.delayed && p.unknown+p.delayed <= p.swaps.count && (p.swaps.count ?
      time(p.maxLagMs) && p.maxLagMs <= to+10000 : p.maxLagMs === null));
}
