// SPDX-License-Identifier: GPL-2.0-or-later
// Keep timing probes in qualification only. Reuse the same guest, audio,
// visible motion and SI checks as the standalone release harness.
import {observeAudioSchedule,audioCoverage} from '../audio-schedule.mjs';
import {startGameplay} from '../endurance-session.mjs';
import {rss,summarize} from '../endurance.mjs';
import {summarizePresentation} from '../presentation.mjs';
import {producerKeys} from '../audio-restore.mjs';
import {observeRefillTrace} from '../refill-trace.mjs';
import {beginRestoreIo,endRestoreIo} from '../restore-io.mjs';
import {beginTransition,transitionReport} from './transition.mjs';
import {installTransitionVi} from './transition-vi.mjs';

export function windowCount(value = '30') {
  if (!['30','120','900','1800','3600'].includes(value)) throw Error('Invalid duration');
  return Number(value) / 30;
}

// The last field fence may delay earlier presentation messages. Drain
// through a barrier and carry later timestamps into the following window.
export function observeSubmissions() {
  window.EJS_dolphinDiagnostics = true;
  window.enduranceDisplay = ({presentation}) => {
    let frames = [], tasks = [], final = false;
    const detach = presentation.observe((kind,at) => frames.push({kind,at}));
    const record = events => {
      for (const event of events)
        tasks.push({at:performance.timeOrigin + event.startTime,ms:event.duration});
    };
    const observer = globalThis.PerformanceObserver?.supportedEntryTypes?.includes('longtask')
      ? new PerformanceObserver(list => record(list.getEntries())) : undefined;
    observer?.observe({type:'longtask'});
    let from = performance.timeOrigin + performance.now();
    return {
      sample() {},
      finishWindow() {
        const to = performance.timeOrigin + performance.now();
        window.finishSubmissions = async () => {
          let complete = false;
          try {
            await presentation.flush();
            if (observer) record(observer.takeRecords());
            const durations = tasks.filter(t => t.at >= from && t.at <= to).map(t => t.ms);
            const mainThread = observer ?
              {longTasks:durations.length,longestMs:Math.max(0,...durations)} : null;
            const sample = {from,to,frames:frames.filter(f => f.at <= to),mainThread,
              ...(observer && {tasks:tasks.filter(t => t.at <= to)})};
            frames = frames.filter(f => f.at > to);
            tasks = tasks.filter(t => t.at > to);
            from = to;
            complete = true;
            return sample;
          } finally {
            if (final || !complete) {
              detach();
              observer?.disconnect();
            }
            delete window.finishSubmissions;
          }
        };
      },
      stop() { final = true; }
    };
  };
}

export async function observePlayback(page,display,transition = false) {
  await page.addInitScript(observeAudioSchedule);
  await page.addInitScript({content:'window.enduranceCoverage = ' + audioCoverage.toString()});
  if (display) await page.addInitScript(observeSubmissions);
  if (transition) {
    await page.addInitScript(installTransitionVi);
    await page.addInitScript({content:'window.beginTransitionIo = ' + beginRestoreIo.toString() +
      '; window.endTransitionIo = ' + endRestoreIo.toString()});
    await page.addInitScript({content:'window.transitionRefill = ' + observeRefillTrace.toString()});
  }
}

// A failed clock attachment must not interrupt normal reset listeners.
export function captureAtRestore(source) {
  const line = 'stats.appliedEpoch = data.epoch;';
  const parts = source.split(line);
  if (parts.length !== 2) throw Error('Unexpected restore acknowledgement');
  return parts.join(line + `
    if (data.epoch === 1) {
      try { window.captureResume(); }
      catch { window.finishResumeAudio = () => { throw Error('Cannot attach Resume audio'); }; }
    }`);
}

// Evaluate at the applied restore or when output is first confirmed.
// Use the same Web Audio context and restore epoch through the sample.
export function beginResumeAudio() {
  const core = window.EJS_emulator.Module;
  const context = core.AL.currentCtx.audioCtx;
  const stats = core.presentation.stats;
  const epoch = stats.epoch;
  const from = context.currentTime;
  const start = performance.now();
  let interrupted = false;
  const stop = () => { interrupted = true; };
  context.addEventListener('statechange',stop);
  window.finishResumeAudio = () => {
    const elapsed = context.currentTime-from;
    if (core.AL.currentCtx?.audioCtx !== context || !epoch ||
        stats.epoch !== epoch || stats.appliedEpoch !== epoch ||
        context.state !== 'running' || interrupted ||
        Math.abs(performance.now()-start - 1000*elapsed) > 250)
      throw Error('Resume audio clock changed');
    if (elapsed < 5) return false;
    context.removeEventListener('statechange',stop);
    delete window.finishResumeAudio;
    return window.enduranceCoverage({from,to:from+5,intervals:window.scheduledAudio(context)});
  };
}

async function sampleWindow(frame,index) {
  let deadline;
  try {
    return await Promise.race([
      frame.evaluate(i => window.enduranceWindow(i),index),
      new Promise((_,reject) => {
        deadline = setTimeout(() => reject(Error('Playback window timeout')),60_000);
      })
    ]);
  } finally {
    clearTimeout(deadline);
  }
}

export async function playback(session,count,display,emit,transition = false,onGap) {
  if (onGap && !transition) throw Error('Worker profiling requires a transition replay');
  if (transition && (!display || count !== 4)) throw Error('Invalid transition window');
  if (display && count > 4) throw Error('Presentation tracing is limited to two minutes');
  await session.restore();
  const {frame} = session;
  const system = await frame.page().context().browser().newBrowserCDPSession();
  const memory = async () => {
    const {processInfo} = await system.send('SystemInfo.getProcessInfo');
    return process.platform === 'linux' ? rss(processInfo) : {};
  };
  try {
    const start = await frame.evaluate(startGameplay,count);
    emit({event:'restored',...start,...await memory()});
    const windows = [];
    for (let i = 0; i < count; ++i) {
      const tracing = transition && i === 2;
      if (tracing) await frame.evaluate(beginTransition,producerKeys.length);
      const row = await sampleWindow(frame,i);
      if (display) {
        const sample = await frame.evaluate(() => window.finishSubmissions());
        row.submissions = summarizePresentation(sample,{extended:true});
        row.mainThread = sample.mainThread;
        if (tracing) row.transition = transitionReport(row.transition,sample,onGap);
        else if (row.transition !== undefined) throw Error('Unexpected transition trace');
      }
      Object.assign(row.memory,await memory());
      windows.push(row);
      emit({event:'window',index:i+1,...row});
    }
    const result = summarize(windows);
    emit({event:'summary',...result});
    if (result.failures.length) throw Error('Playback qualification failed');
  } finally {
    await system.detach();
  }
}
