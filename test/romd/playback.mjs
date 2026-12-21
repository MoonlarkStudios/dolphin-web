// SPDX-License-Identifier: GPL-2.0-or-later
// Keep timing probes in qualification only. Reuse the same guest, audio,
// visible motion and SI checks as the standalone release harness.
import {observeAudioSchedule,audioCoverage} from '../audio-schedule.mjs';
import {startGameplay} from '../endurance-session.mjs';
import {rss,summarize} from '../endurance.mjs';
import {summarizePresentation} from '../presentation.mjs';

export function windowCount(value = '30') {
  if (!['30','120','900','1800','3600'].includes(value)) throw Error('Invalid duration');
  return Number(value) / 30;
}

// Use the worker submission clock. Flush its queue before removing the
// listener, then let frameCoverage exclude late out-of-window samples.
function observeSubmissions() {
  window.EJS_dolphinDiagnostics = true;
  window.enduranceDisplay = ({presentation}) => {
    const frames = [];
    const stop = presentation.observe((kind,at) => frames.push({kind,at}));
    const from = performance.timeOrigin + performance.now();
    return {
      sample() {},
      finishWindow() {
        const to = performance.timeOrigin + performance.now();
        window.finishSubmissions = async () => {
          try {
            await presentation.flush();
            return {from,to,frames};
          } finally {
            stop();
            delete window.finishSubmissions;
          }
        };
      },
      stop() {}
    };
  };
}

export async function observePlayback(page,display) {
  await page.addInitScript(observeAudioSchedule);
  await page.addInitScript({content:'window.enduranceCoverage = ' + audioCoverage.toString()});
  if (display) await page.addInitScript(observeSubmissions);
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

export async function playback(session,count,display,emit) {
  if (display && count !== 1) throw Error('Presentation tracing requires one window');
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
      const row = await sampleWindow(frame,i);
      if (display) {
        const sample = await frame.evaluate(() => window.finishSubmissions());
        row.submissions = summarizePresentation(sample,{extended:true});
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
