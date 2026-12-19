// SPDX-License-Identifier: GPL-2.0-or-later
import {audioCoverage} from './audio-schedule.mjs';

// First arm the caption observer. Waiting for a round trip from Playwright
// after Running could drop precisely the stalls we want to measure.
export function armStartup(start) {
  const caption = document.querySelector('output');
  const observer = new MutationObserver(() => {
    if (caption.textContent !== 'Running') return;
    observer.disconnect();
    start();
  });
  observer.observe(caption, {childList:true});
}

// Runs on the page between the Running caption and observation of compiler
// readiness. No additional field fences, driver queries or simulated input.
export function observeStartup() {
  const {AL} = window.EJS_emulator.Module;
  const context = AL.currentCtx;
  const clock = context.audioCtx;
  const {getSourceParam} = AL;
  const sources = Object.values(context.sources);
  if (clock.state !== 'running' || sources.length !== 1 || typeof getSourceParam !== 'function')
    throw Error('Startup audio unavailable');
  const from = clock.currentTime;
  const submissions = [], frames = [];
  let interrupted = document.hidden, frame;
  const interrupt = () => { interrupted = true; };
  // Chromium may deliver the initial running notification just after
  // the caption, even though the context was already running at entry.
  // Any suspension or further transition invalidates this observation.
  let notified = false;
  function stateChanged() {
    if (clock.state !== 'running' || notified) interrupt();
    notified = true;
  }
  const append = series => {
    if (series.length >= 131072) interrupt();
    else series.push(clock.currentTime);
  };
  function tick() {
    append(frames);
    frame = requestAnimationFrame(tick);
  }
  frame = requestAnimationFrame(tick);
  document.addEventListener('visibilitychange', interrupt);
  clock.addEventListener('statechange', stateChanged);
  // The linked OpenAL driver checks AL_SOURCE_STATE after queueing a packet.
  AL.getSourceParam = function(api, id, param) {
    if (api === 'alGetSourcei' && param === 0x1010 && context.sources[id] === sources[0])
      append(submissions);
    return getSourceParam.apply(this, arguments);
  };
  window.finishStartup = () => {
    delete window.finishStartup;
    AL.getSourceParam = getSourceParam;
    cancelAnimationFrame(frame);
    document.removeEventListener('visibilitychange', interrupt);
    clock.removeEventListener('statechange', stateChanged);
    if (interrupted || AL.currentCtx !== context || clock.state !== 'running')
      throw Error('Startup clock interrupted');
    const to = clock.currentTime;
    return {from, to, frames, submissions, intervals:window.scheduledAudio(clock)
      .filter(item => item.at < to && item.end > from && item.end > item.at)};
  };
}

export function startupReport({from, to, frames, submissions, intervals}) {
  if (![from, to].every(Number.isFinite) || to <= from) throw Error('Invalid startup window');
  const ms = seconds => Math.round(seconds * 100000) / 100;
  function cadence(series, end) {
    let previous = from, count = 0, longest = 0, over50 = 0;
    const visit = at => {
      const dt = at - previous;
      if (!Number.isFinite(dt) || dt < 0 || at > to) throw Error('Invalid startup event');
      if (at > previous + 0.05) ++over50;
      longest = Math.max(longest, dt);
      previous = at;
    };
    for (const at of series) {
      if (at > to) throw Error('Invalid startup event');
      if (at >= end) break;
      visit(at);
      ++count;
    }
    visit(end);
    return {count, longestMs:ms(longest), over50};
  }
  function observe(end) {
    return {audio:audioCoverage({from, to:end, intervals}),
      frames:cadence(frames, end), submissions:cadence(submissions, end)};
  }
  return {durationMs:ms(to - from), whole:observe(to),
    firstThree:to - from >= 3 ? observe(from + 3) : null};
}
