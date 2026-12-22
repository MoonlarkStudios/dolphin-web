import {guestCpuSampler, summarizeCpu} from './guest-cpu.mjs';
import {cdpDeadline} from './guest-cdp.mjs';
import {summarizeRepeats, validateRepeatContext} from './guest-repeats.mjs';
import {summarizeAdmission} from './guest-admission.mjs';

// User Timing instant events carry Chromium's monotonic wall and thread
// clocks in microseconds. Keep only these test marks in the fresh browser.
export async function beginGuestTrace(browser,compiler) {
  const session = await browser.newBrowserCDPSession();
  const marks = [];
  session.on('Tracing.dataCollected', ({value}) => {
    for (const {name, cat, ph, pid, tid, ts, tts} of value) {
      if (cat === 'blink.user_timing' && ph === 'I' && name.startsWith('dolphin.'))
        marks.push({name, pid, tid, ts, tts});
    }
  });
  try {
    if (compiler) {
      const {categories} = await cdpDeadline(session.send('Tracing.getCategories'));
      if (!categories.includes('v8.wasm')) throw Error('Missing Wasm tracing');
      session.on('Tracing.dataCollected',compiler.collect);
    }
    await cdpDeadline(session.send('Tracing.start', {
      categories:compiler ? '-*,blink.user_timing,v8.wasm' : '-*,blink.user_timing',transferMode:'ReportEvents'
    }));
  } catch (error) {
    await cdpDeadline(session.detach());
    throw error;
  }
  return async () => {
    try {
      const complete = new Promise(resolve => session.once('Tracing.tracingComplete', resolve));
      const [,result] = await cdpDeadline(Promise.all([session.send('Tracing.end'),complete]));
      if (result.dataLossOccurred) throw Error('Guest trace lost events');
      return marks;
    } finally {
      await cdpDeadline(session.detach());
    }
  };
}

// A resume mark comes from RetroArch, on a different thread. Its wall
// timestamp divides the field. Its CPU clock has no relation to Dolphin's.
export function guestThreads(marks, intervals, threshold,
  {linked, direct = false, periodFields = intervals.length, cpu, repeatContext = false, scheduler}) {
  if (!Number.isSafeInteger(periodFields) || periodFields <= 0 || intervals.length % periodFields)
    throw Error('Incomplete guest trace period');
  const boundaries = new Map(), resumes = new Map(), entries = new Map(), admits = [];
  for (const mark of marks) {
    if (direct && mark.name.startsWith('dolphin.admit.')) {
      admits.push(mark);
      continue;
    }
    const parts = /^dolphin\.(field|break|resume|enter)\.(\d+)(?:\.(\d+))?$/.exec(mark.name);
    if (!parts || ![mark.pid, mark.tid, mark.ts].every(Number.isSafeInteger))
      throw Error('Invalid guest trace mark');
    const [, kind, number, turn] = parts;
    if ((turn !== undefined) !== (direct && kind === 'resume'))
      throw Error('Unexpected or missing worker turn on guest trace mark');
    const index = Number(number);
    const target = kind === 'resume' ? resumes : kind === 'enter' ? entries : boundaries;
    if (target.has(index) || index > intervals.length || (target !== boundaries && index === intervals.length))
      throw Error('Duplicate or out-of-range guest trace mark');
    if (!linked && kind !== 'field') throw Error('Unexpected standalone adapter mark');
    target.set(index, {...mark, kind, turn:Number(turn)});
  }
  if (boundaries.size !== intervals.length + 1) throw Error('Missing guest trace boundary');
  const first = boundaries.get(0);
  const sample = cpu && guestCpuSampler(cpu.profile, cpu.symbols, first, boundaries.get(intervals.length), cpu.scriptId);
  const rows = [];
  let hostTid, nativeMs = 0, maxSkewMs = 0;
  for (const [index, interval] of intervals.entries()) {
    const a = boundaries.get(index), b = boundaries.get(index + 1);
    if (b.pid !== first.pid || b.tid !== first.tid || !Number.isSafeInteger(a.tts) ||
        !Number.isSafeInteger(b.tts) || a.tts > b.tts || a.ts >= b.ts)
      throw Error('Invalid guest thread clock or identity');
    const resume = resumes.get(index), entry = entries.get(index);
    if ((a.kind === 'break') !== !!resume || !!resume !== !!entry)
      throw Error('Guest break, resume and entry mismatch. Rebuild the guest profile.');
    if (resume) {
      hostTid ??= resume.tid;
      if (resume.pid !== first.pid || resume.tid === first.tid || resume.tid !== hostTid ||
          resume.ts < a.ts || resume.ts > b.ts)
        throw Error('Invalid guest resume thread or timestamp');
      if (entry.pid !== first.pid || entry.tid !== first.tid || entry.ts < resume.ts || entry.ts > b.ts ||
          !Number.isSafeInteger(entry.tts) || entry.tts < a.tts || entry.tts > b.tts)
        throw Error('Invalid guest interpreter entry thread or timestamp');
    }
    nativeMs += interval.wall;
    maxSkewMs = Math.max(maxSkewMs, Math.abs((b.ts - first.ts) / 1000 - nativeMs));
    rows.push({
      interval,
      ...(sample && {cpuProfile:sample(a, entry ?? a, b)}),
      wall:(b.ts - a.ts) / 1000, cpu:(b.tts - a.tts) / 1000,
      before:resume ? (resume.ts - a.ts) / 1000 : 0, resumed:!!resume,
      latency:entry ? (entry.ts - resume.ts) / 1000 : 0,
      afterWall:entry ? (b.ts - entry.ts) / 1000 : 0,
      afterCpu:entry ? (b.tts - entry.tts) / 1000 : 0,
      slow:interval.wall > threshold
    });
  }
  if (first.tts === boundaries.get(intervals.length).tts) throw Error('Guest CPU clock did not advance');
  // Split only after validating the full trace. The field at a period
  // boundary belongs to the interval starting there, including its resume.
  const periods = [];
  for (let i = 0; i < rows.length; i += periodFields) {
    const group = rows.slice(i, i + periodFields);
    periods.push({all:summary(group), slow:summary(group.filter(r => r.slow))});
  }
  const slow = rows.filter(r => r.slow);
  const pictures = intervals.some(i => i.picture);
  if (repeatContext && (!direct || !pictures)) throw Error('Repeat context requires direct guest pictures');
  const turns = repeatContext ? [] : undefined;
  const admission = direct && summarizeAdmission(admits, boundaries, resumes, intervals, threshold, turns);
  const thread = {maxSkewMs, periods, all:summary(rows), slow:summary(slow),
    ...(pictures && pictureGroups(rows, turns, periodFields)),
    ...(direct && {admission}),
    slowResumed:summary(slow.filter(r => r.resumed)),
    slowContinuous:summary(slow.filter(r => !r.resumed))};
  if (repeatContext) validateRepeatContext(thread, {requirePairs:true});
  if (scheduler) thread.scheduler = scheduler(first, boundaries.get(intervals.length));
  return thread;
}

// The CPU's VI ID determines the source interval. Groups of neighbors
// cross period boundaries but never wrap across the capture.
function pictureGroups(rows, turns, periodFields) {
  if (turns) rows = rows.map((row, i) => ({...row, turn:turns[i]}));
  const groups = {fresh:[], duplicate:[], noOutput:[], pending:[],
    beforeFresh:[], afterFresh:[], beforeDuplicate:[], afterDuplicate:[]};
  for (const [i, row] of rows.entries()) {
    const kind = row.interval.picture?.kind;
    if (!['fresh', 'duplicate', 'noOutput', 'pending'].includes(kind))
      throw Error('Invalid guest picture interval');
    groups[kind].push(row);
    if (kind !== 'fresh' && kind !== 'duplicate') continue;
    const fresh = kind === 'fresh';
    if (i > 0) (fresh ? groups.beforeFresh : groups.beforeDuplicate).push(rows[i - 1]);
    if (i + 1 < rows.length) (fresh ? groups.afterFresh : groups.afterDuplicate).push(rows[i + 1]);
  }
  const pictures = Object.fromEntries(Object.entries(groups).map(([name, fields]) => {
    const swaps = fields.map(r => r.interval.picture).filter(p => p.behind !== undefined);
    const sum = fn => fields.reduce((n, {interval}) => n + fn(interval), 0);
    const video = fn => swaps.reduce((n, p) => n + fn(p), 0);
    return [name, {...summary(fields), slowFields:fields.filter(r => r.slow).length,
      blocks:sum(f => f.picture.blocks), idleTicks:sum(f => f.picture.idle), copies:sum(f => f.picture.copies),
      observedSwaps:swaps.length, held:video(p => p.held), late:video(p => p.late),
      behind:video(p => p.behind > 0), behindChunks:video(p => p.behind), fifoBytes:video(p => p.bytes),
      gpuWaitMs:sum(f => f.gpuWait), sleepMs:sum(f => f.sleep)}];
  }));
  return {pictures, ...(turns && {repeatContext:summarizeRepeats(rows, groups, periodFields)})};
}

function summary(rows) {
  const sum = fn => rows.reduce((total, row) => total + fn(row), 0);
  const wallMs = sum(r => r.wall), cpuMs = sum(r => r.cpu);
  // A restart includes state changes, notification and scheduling up to
  // entry into CachedInterpreter::Run. Only the guest supplies CPU time.
  const delays = rows.filter(r => r.resumed).map(r => r.latency).sort((a, b) => a - b);
  const percentile = p => delays[Math.ceil(p * delays.length) - 1];
  const restart = delays.length ? {
    totalMs:sum(r => r.latency), p50Ms:percentile(.50), p95Ms:percentile(.95), maxMs:delays.at(-1),
    afterEntryWallMs:sum(r => r.afterWall), afterEntryCpuMs:sum(r => r.afterCpu)
  } : null;
  // Some CPU work can overlap the span before SetStepping(false). Even
  // assigning all guest CPU to the remaining span leaves this much off CPU.
  return {fields:rows.length, resumed:delays.length, restart, wallMs, cpuMs,
    ...(rows[0]?.cpuProfile && {cpuProfile:summarizeCpu(rows)}),
    offCpuMs:wallMs - cpuMs, beforeResumeMs:sum(r => r.before),
    outsideResumeMinMs:sum(r => Math.max(0, r.wall - r.cpu - r.before))};
}
