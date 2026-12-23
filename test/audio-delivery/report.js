// SPDX-License-Identifier: GPL-2.0-or-later
import {countExecution, executionTally, validExecution} from './execution.js';
import {stageNames} from './production.js';
import {PREFILL, SHORTAGE} from './ring.js';

const rate = 48000;
const ms = frames => Math.round(frames / 48 * 100) / 100;
const frame = time => Math.round(time * rate);
const check = ok => { if (!ok) throw Error('[endurance:delivery-records]'); };

function windowOf({records, overflow}, from, to) {
  check(!overflow && to > from);
  const start = records.findIndex(r => r.frame + r.frames > from);
  check(start >= 0 && records[start].frame <= from);
  let i = start, next = records[i].frame;
  while (next < to) {
    const r = records[i++];
    if (!r || r.frame !== next)
      throw Error('[endurance:delivery-records] Expected frame ' + next + ', received ' + (r?.frame ?? 'end'));
    check(r.frames === 128 && r.played >= 0 && r.played <= r.frames);
    next += r.frames;
  }
  if (i < records.length) check(records[i].frame === next);
  const rows = records.slice(start, i);
  // Verify the global clock separately. A hold must repeat exactly the
  // last confirmed frame until the global catches up to the sample ramp.
  // An open-ended hold, changing lag or disagreement across processors
  // cannot establish a common time base. Never retime a render.
  let heldGlobals = 0, longestHold = 0;
  for (let j = start; j < i; ++j) {
    const held = records[j].reportedFrame;
    if (held === undefined) continue;
    const first = j;
    while (j + 1 < i && records[j + 1].reportedFrame === held) ++j;
    if (held !== records[first].frame - 128 ||
        records[first - 1]?.frame !== held || records[first - 1].reportedFrame !== undefined ||
        records[j + 1]?.frame !== records[j].frame + 128 || records[j + 1].reportedFrame !== undefined)
      throw Error('[endurance:delivery-records] Expected frame ' + records[first].frame + ', global reported ' + held);
    heldGlobals += j - first + 1;
    longestHold = Math.max(longestHold, j - first + 1);
  }
  const nextRecord = records[i];
  return {start, rows, heldGlobals, longestHold, bracket:nextRecord?.frame === to && nextRecord.frames === 128 &&
    nextRecord.reportedFrame === undefined};
}

// Signal is classified once per render quantum. Only frame delivery and
// missing frames have sample precision. A buffer may carry silence.
function signal(rows, from, to) {
  let audible = 0, quiet = 0, worst = 0, first;
  for (const r of rows) {
    const start = Math.max(from, r.frame);
    const n = Math.min(to, r.frame + r.frames) - start;
    if (r.signal) {
      first ??= start;
      audible += n;
      quiet = 0;
    } else {
      quiet += n;
      worst = Math.max(worst, quiet);
    }
  }
  return {signalMs:ms(audible), worstQuietMs:ms(worst),
    firstSignalMs:first === undefined ? null : ms(first - from)};
}

function transport(rows, live, from, to) {
  check(rows.length === live.length);
  let prefill = 0, shortage = 0, flush = 0, gap = 0, worst = 0;
  let shadowOnly = 0, liveOnly = 0, acknowledged = false;
  const depth = [];
  for (const [i,r] of rows.entries()) {
    check(r.reportedFrame === live[i].reportedFrame &&
      r.frame === live[i].frame && (r.epoch === 1 || (!acknowledged && !r.epoch && !r.signal)));
    const start = Math.max(from, r.frame);
    const end = Math.min(to, r.frame + r.frames);
    const n = end - start;
    if (!r.epoch) {
      flush += n;
      gap += n;
    } else {
      acknowledged = true;
      check((r.flags === PREFILL && !r.played) ||
        r.flags === (r.played < r.frames ? SHORTAGE : 0));
      const delivered = Math.max(0, Math.min(end, r.frame + r.played) - start);
      if (delivered) gap = 0;
      gap += n - delivered;
      if (r.flags === PREFILL) prefill += n;
      else shortage += n - delivered;
      depth.push(r.depth);
    }
    worst = Math.max(worst, gap);
    if (r.signal && !live[i].signal) shadowOnly += n;
    if (live[i].signal && !r.signal) liveOnly += n;
  }
  check(acknowledged);
  depth.sort((a,b) => a-b);
  return {...signal(rows, from, to), shadowOnlyMs:ms(shadowOnly), liveOnlyMs:ms(liveOnly),
    uncoveredMs:ms(flush + prefill + shortage), worstGapMs:ms(worst),
    flushMs:ms(flush), prefillMs:ms(prefill), shortageMs:ms(shortage),
    depthP50Ms:ms(depth[Math.floor(depth.length / 2)])};
}

const observations = new Set(['epoch', 'stamp', 'credits', 'guest', 'worker', 'ticks', 'guarded']);
function difference(a, b) {
  const result = {};
  for (const key of Object.keys(a)) {
    if (observations.has(key)) continue;
    if (typeof a[key] === 'object') result[key] = difference(a[key], b[key]);
    else {
      result[key] = b[key] - a[key];
      // A rewind can recover a skipped window.
      check(Number.isInteger(result[key]) && (key === 'skipped' || result[key] >= 0));
    }
  }
  return result;
}

function stageBetween(a, b) {
  if (!b || a.stamp === null || a.stamp !== b.stamp) return 'unknown';
  const stage = stageNames[a.stamp & 15];
  if (stage !== 'waitSlot') return stage;
  // Only the worker can grant another field, after leaving waitSlot.
  // The guest can spend either or both credits during this wait.
  check(b.credits <= a.credits);
  if (b.credits === 2) return 'waitSlot';
  return a.credits < 2 ? 'slotOpen' : 'unknown';
}

// Estimate time in each stage on the render clock. Count an interval only
// if the same transition serial brackets it. This distinguishes a worker
// that left and re-entered a stage between two samples from one that stayed.
// Attribute neither CPU time nor a reason for waiting to the worker.
function stageFrames(live, samples, immediate) {
  const tally = () => Object.fromEntries([...stageNames, 'slotOpen', 'unknown'].map(name => [name, 0]));
  const framesByStage = {all:tally(), shortage:tally(),
    noPullWithInput:tally(), noPullWithoutInput:tally(), noPullBoundary:tally()};
  const execution = Object.fromEntries(Object.keys(framesByStage).map(group => [group, executionTally()]));
  const stages = live.map((_, i) => stageBetween(samples[i], samples[i + 1]));
  // Use exactly the same frame intersections for both levels of detail.
  function add(group, i, frames) {
    framesByStage[group][stages[i]] += frames;
    countExecution(execution[group], stages[i], samples[i], samples[i + 1], frames);
  }
  for (const [i, {frames}] of live.entries()) {
    add('all', i, frames);
    const r = immediate[i];
    if (r.epoch && r.flags === SHORTAGE) add('shortage', i, frames - r.played);
  }
  return {
    framesByStage, execution,
    noPull(first, last, start, end, group) {
      // A quantum crossing a 100 ms boundary contributes to both bins.
      for (let i = first; i < last; ++i) {
        const {frame, frames} = live[i];
        add(group, i, Math.min(end, frame + frames) - Math.max(start, frame));
      }
    }
  };
}

// A changed outer bracket alone cannot locate a publication in this bin.
// Require the inner bracket for positive evidence and retain uncertainty.
function noInput(a, b) {
  return a.published === b.published && a.dropped === b.dropped;
}

function activity(a, b) {
  return !noInput(a.dma, b.dma) || !noInput(a.stream, b.stream);
}

// Look for complete 100 ms intervals with no post-gain signal, no
// worklet output and no packet arrivals. Bracket each bin with the
// quantum starts at or outside its edges. The FIFOs use overlapping input
// windows, so their counts must never be added or treated as output frames.
function productionSummary(live, immediate, buffered, samples, packets, from, to) {
  const bins = {total:0, dry:0, bracketed:0, noHandoff:0, noPull:0, noFresh:0, noDma:0, noStream:0, noInput:0};
  const stages = stageFrames(live, samples, immediate);
  let cursor = 0, p = 0;
  for (let start = from; start < to; start += 4800) {
    const end = start + 4800;
    check(end <= to);
    while (p < packets.length && frame(packets[p]) < start) ++p;
    let dry = p === packets.length || frame(packets[p]) >= end;
    const first = cursor;
    // 100 ms spans 37.5 quanta. Include both bins' boundary quantum
    // when checking for signal, but count each counter interval once.
    if (first && live[first - 1].frame + 128 > start &&
        (live[first - 1].signal || immediate[first - 1].played || buffered[first - 1].played)) dry = false;
    while (cursor < live.length && live[cursor].frame < end) {
      const i = cursor++;
      if (live[i].signal || immediate[i].played || buffered[i].played) dry = false;
    }
    ++bins.total;
    if (!dry) continue;
    ++bins.dry;
    const left = live[first].frame === start ? first : first - 1;
    const a = samples[left];
    const b = samples[cursor];
    // The final boundary may have no following sample when the probe
    // disconnects. Never turn an unknown transition into a stalled stage.
    if (!b) continue;
    ++bins.bracketed;
    if (a.handedOff === b.handedOff) ++bins.noHandoff;
    if (a.dma.fresh === b.dma.fresh && a.stream.fresh === b.stream.fresh) ++bins.noFresh;
    // Overflow drops an incoming window before publication.
    const dma = noInput(a.dma, b.dma);
    const stream = noInput(a.stream, b.stream);
    if (dma) ++bins.noDma;
    if (stream) ++bins.noStream;
    if (dma && stream) ++bins.noInput;
    if (a.pulls === b.pulls) {
      ++bins.noPull;
      const right = live[cursor - 1].frame + 128 === end ? cursor : cursor - 1;
      const group = dma && stream ? 'noPullWithoutInput'
        : activity(samples[first], samples[right]) ? 'noPullWithInput' : 'noPullBoundary';
      stages.noPull(left, cursor, start, end, group);
    }
  }
  return {bins, framesByStage:stages.framesByStage, execution:stages.execution};
}

export function deliveryReport({start, ack, seconds, packets, live, measurements, production, intervals,
  guarded = false}, coverage) {
  check([5,15].includes(seconds) && measurements.length === 2 && start <= ack && typeof guarded === 'boolean');
  const from = frame(ack);
  check(from % 128 === 0);
  const summarize = duration => {
    const to = from + rate * duration;
    const windows = [live, ...measurements].map(m => windowOf(m, from, to));
    const [{rows, start:index}, {rows:immediate}, {rows:buffered}] = windows;
    // The extra sample is outside the signal window. Only use it to
    // bracket the last production interval when all clocks agree.
    const extra = windows.every(w => w.bracket) ? 1 : 0;
    const samples = production.slice(index, index + rows.length + extra);
    check(samples.length === rows.length + extra &&
      samples.every(s => s?.epoch === 1 && s.guarded === guarded && validExecution(s) &&
        (guarded || (!s.dma.withheld && !s.stream.withheld))));
    const last = samples.at(-1);
    const scheduled = coverage({from:ack, to:ack + duration, intervals});
    return {seconds:duration, heldGlobals:windows[0].heldGlobals, longestHold:windows[0].longestHold,
      globalClockContinuous:windows[0].heldGlobals === 0,
      scheduleGapMs:scheduled.uncoveredMs,
      packets:packets.filter(t => t >= ack && t < ack + duration).length,
      production:difference(samples[0], last), sinceRestore:{dma:last.dma, stream:last.stream},
      live:signal(rows, from, to),
      immediate:transport(immediate, rows, from, to), buffered:transport(buffered, rows, from, to),
      ...productionSummary(rows, immediate, buffered, samples, packets, from, to)};
  };
  return {guarded, ackMs:ms(from - frame(start)), packetsObserved:packets.length,
    queues:measurements.map(({counts}) => ({prefill:counts.prefillFrames,
      accepted:counts.accepted, rejected:counts.rejected, peak:counts.peak})),
    firstFive:summarize(5), ...(seconds === 15 && {firstFifteen:summarize(15)})};
}
