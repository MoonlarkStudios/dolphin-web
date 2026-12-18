// Playwright only. Observe the linked driver's Web Audio schedule without
// connecting another output, polling the core or retaining sample buffers.
export function observeAudioSchedule() {
  const schedules = new WeakMap();
  window.scheduledAudio = context => schedules.get(context) ?? [];
  const byNode = new WeakMap();
  const proto = AudioBufferSourceNode.prototype;
  const {start, stop} = proto;
  const current = () => window.EJS_emulator?.Module?.AL?.currentCtx?.audioCtx;
  proto.start = function(when = 0, offset = 0, duration) {
    const result = start.apply(this, arguments);
    if (this.context === current() && this.buffer && !this.loop) {
      const now = this.context.currentTime;
      const at = Math.max(now, when);
      const length = Math.min(duration ?? Infinity, this.buffer.duration - offset) / this.playbackRate.value;
      const active = channel => this.buffer.getChannelData(channel).some(x => Math.abs(x) > 1e-5);
      const signal = active(0) || (this.buffer.numberOfChannels > 1 && active(1));
      const item = {at, end:at + length, queued:now, signal};
      byNode.set(this, item);
      if (!schedules.has(this.context)) schedules.set(this.context, []);
      schedules.get(this.context).push(item);
    }
    return result;
  };
  proto.stop = function(when = 0) {
    const result = stop.apply(this, arguments);
    const item = byNode.get(this);
    if (item) item.end = Math.min(item.end, Math.max(this.context.currentTime, when));
    return result;
  };
  window.beginAudioAudit = () => {
    const core = window.EJS_emulator.Module;
    const snapshot = () => JSON.parse(core.UTF8ToString(core._DolphinWeb_AudioStats()));
    const before = snapshot();
    const context = current();
    if (context?.state !== 'running') throw Error('OpenAL is not running');
    // Emscripten 5.0.7 forwards alGetSourcei here. The pinned driver queries
    // AL_SOURCE_STATE once per successful queue submission. Count just those
    // calls, independently of the Web Audio nodes scheduled for each packet.
    const {AL} = core;
    const {getSourceParam} = AL;
    let stateQueries = 0;
    AL.getSourceParam = function(api, id, param) {
      if (api === 'alGetSourcei' && param === 0x1010) ++stateQueries;
      return getSourceParam.apply(this, arguments);
    };
    const from = context.currentTime;
    let transitions = 0;
    const changed = () => ++transitions;
    context.addEventListener('statechange', changed);
    return () => {
      AL.getSourceParam = getSourceParam;
      context.removeEventListener('statechange', changed);
      if (current() !== context || context.state !== 'running' || transitions)
        throw Error('OpenAL context changed during measurement');
      const to = context.currentTime;
      if (!stateQueries) throw Error('No OpenAL source state queries observed');
      return {from, to, before, after:snapshot(), stateQueries,
        intervals:window.scheduledAudio(context).filter(r => r.at < to && r.end > from && r.end > r.at)};
    };
  };
}

// Union the intervals on the output context clock. This detects holes in
// the schedule, not silence within source audio or device-side glitches.
export function audioCoverage({from, to, intervals}) {
  const gaps = [], lead = [];
  let cursor = from, signal = 0;
  if (!(to > from) || !Number.isFinite(to - from)) throw Error('Missing audio clock');
  for (const {at, end, queued, signal:nonSilent} of intervals.toSorted((a,b) => a.at - b.at)) {
    if (![at, end, queued].every(Number.isFinite) || queued > at) throw Error('Invalid audio timing');
    if (end <= from || end <= at || at >= to) continue;
    if (at > cursor) gaps.push((at - cursor) * 1000);
    cursor = Math.max(cursor, end);
    if (nonSilent) ++signal;
    lead.push((at - queued) * 1000);
  }
  if (to > cursor) gaps.push((to - cursor) * 1000);
  lead.sort((a,b) => a-b);
  const gapMs = gaps.reduce((a,b) => a+b, 0);
  const round = n => Math.round(n * 100) / 100;
  const percentile = p => lead.length ? round(lead[Math.ceil(lead.length * p) - 1]) : null;
  return {
    seconds:round(to - from), buffers:lead.length, nonSilent:signal,
    uncoveredMs:round(gapMs), uncoveredPercent:round(gapMs / (10 * (to - from))),
    gapsOver1Ms:gaps.filter(n => n > 1).length, worstGapMs:round(Math.max(0, ...gaps)),
    leadP05Ms:percentile(.05), leadP50Ms:percentile(.5), leadP95Ms:percentile(.95)
  };
}

export function summarizeAudio(sample) {
  const coverage = audioCoverage(sample);
  if (!coverage.nonSilent) throw Error('No non-silent audio scheduled');
  const {before, after} = sample;
  if (!(before.rate > 0) || before.rate !== after.rate) throw Error('Invalid OpenAL rate');
  const driver = {rate:before.rate};
  const counters = ['submitted','rejected','suspended','restarts','resets','added','trimmed'];
  // Preserve comparison with builds predating the pressure counters.
  if ('limited' in before || 'refills' in before || 'limited' in after || 'refills' in after)
    counters.push('limited', 'refills');
  for (const name of counters) {
    const value = after[name] - before[name];
    if (!Number.isSafeInteger(value) || value < 0) throw Error('Invalid OpenAL counter ' + name);
    driver[name] = value;
  }
  if (!driver.submitted || driver.suspended || driver.resets) throw Error('Interrupted OpenAL output');
  return {driver, stateQueries:sample.stateQueries, ...coverage};
}
