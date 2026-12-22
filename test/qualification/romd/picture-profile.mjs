// SPDX-License-Identifier: GPL-2.0-or-later
// Diagnostic only. CDP and V8 use monotonic wall time. Neither measures
// thread execution time. The caller projects the private profile in memory.
import {beginGuestCpu} from '../../guest-worker.mjs';

const failed = stage => Error('Qualification failed at picture profile '+stage);

async function playerSession(browser,frame) {
  const page = frame.page(), context = page.context();
  if (context.browser() !== browser || frame === page.mainFrame() || frame.isDetached())
    throw failed('frame');
  try {
    return await context.newCDPSession(frame);
  } catch (error) {
    // Playwright exposes a separate target only for out-of-process frames.
    if (!error.message?.includes('does not have a separate CDP session') || frame.isDetached())
      throw failed('frame');
    return context.newCDPSession(page);
  }
}

export async function startPictureProfile(browser,frame,symbols) {
  let session, sampler, closing, origin, startedBefore, startedAfter, last = 0;
  async function read() {
    try {
      if (frame.isDetached() || new URL(frame.url()).origin !== origin) throw failed('frame');
      const {metrics} = await session.send('Performance.getMetrics');
      const times = metrics.filter(m => m.name === 'Timestamp');
      const seconds = times[0]?.value;
      const stamp = Math.round(seconds*1e6);
      if (times.length !== 1 || !Number.isFinite(seconds) || !Number.isSafeInteger(stamp) ||
          stamp <= 0 || stamp < last) throw failed('clock');
      return last = stamp;
    } catch {
      throw failed('clock');
    }
  }

  // The sampler releases its own browser session when consumed, even on
  // failure. Never send a second Profiler.stop on an already detached target.
  async function drain() {
    const finish = sampler;
    sampler = undefined;
    return finish();
  }
  async function release() {
    if (sampler) await drain().catch(() => {});
    if (session) await session.detach().catch(() => {});
  }
  let stage = 'frame';
  try {
    origin = new URL(frame.url()).origin;
    session = await playerSession(browser,frame);
    stage = 'clock';
    await session.send('Performance.enable',{timeDomain:'timeTicks'});
    startedBefore = await read();
    stage = 'worker';
    sampler = await beginGuestCpu(browser,session,symbols,'emulatorjs-worker',origin);
    stage = 'clock';
    startedAfter = await read();
  } catch {
    await release();
    throw failed(stage);
  }

  async function collect() {
    try {
      const before = await read();
      const result = await drain().catch(() => { throw failed('worker'); });
      const after = await read();
      const {startTime,endTime} = result.profile ?? {};
      if (!Number.isSafeInteger(startTime) || !Number.isSafeInteger(endTime) ||
          startedBefore > startTime || startTime > startedAfter ||
          before > endTime || endTime > after || startTime >= endTime)
        throw failed('clock alignment');
      return result;
    } finally {
      await release();
    }
  }

  return {
    async clock() {
      if (closing) throw failed('closed');
      return read();
    },
    async finish() {
      if (closing) throw failed('closed');
      closing = collect();
      return closing;
    },
    async stop() {
      closing ??= release();
      await closing.catch(() => {});
    }
  };
}
