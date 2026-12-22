// SPDX-License-Identifier: GPL-2.0-or-later
import {frameCoverage} from '../presentation.mjs';
import {installProbe} from './probe.mjs';
import {installTransitionVi} from './transition-vi.mjs';

function replaceOnce(source,anchor,replacement) {
  const parts = source.split(anchor);
  if (parts.length !== 2) throw Error('Unexpected pacing probe source');
  return parts.join(replacement);
}

// Both arms take the same two verified routes. Only the requested value
// differs. Leave the normal scratch worker shutdown and player gain alone.
export function pacingSource(name,source,enabled) {
  if (typeof enabled !== 'boolean') throw Error('Missing pacing arm');
  if (name === 'mounted-regions.js') {
    const anchor = 'const pacing = core.dolphinPaceTranslation === true';
    return replaceOnce(source,anchor,'core.dolphinPaceTranslation = ' + enabled + ';\n  ' + anchor);
  }
  if (name !== 'host.js') throw Error('Unknown pacing probe');
  const ack = 'stats.appliedEpoch = data.epoch;';
  const host = replaceOnce(source,'diagnostics = false, WorkerClass','diagnostics = true, WorkerClass');
  return replaceOnce(host,ack,ack + ' if (data.epoch === 1) window.captureResume();');
}

export async function installPacing(page,origin,version,files,enabled) {
  await page.addInitScript(installTransitionVi);
  await page.addInitScript({content:'window.EJS_dolphinDiagnostics = true; window.pacingPictures = ' +
    frameCoverage.toString() +
    '; window.captureResume = ' + beginPacing.toString()});
  return installProbe(page,origin,version,files,'data/cores/dolphin-webgpu/',
    ['host.js','mounted-regions.js'],(name,source) => pacingSource(name,source,enabled));
}

// Only the caller checks this after the regular compiler has finished.
// Zero waits do not establish whether the treatment helps or hurts.
export function pacingExposure(enabled,{requested,metrics}) {
  if (typeof enabled !== 'boolean' || requested !== enabled ||
      (!enabled && metrics !== undefined) || (enabled &&
        ![metrics?.pauses,metrics?.waitedMs].every(n => Number.isSafeInteger(n) && n >= 0)))
    throw Error('Invalid pacing arm');
  const pauses = metrics?.pauses ?? 0, waitedMs = metrics?.waitedMs ?? 0;
  if (!pauses && waitedMs) throw Error('Pacing time without a pause');
  return {enabled,pauses,waitedMs,exposed:pauses > 0 && waitedMs > 0};
}

// Require evidence even if the browser automation returned an early
// sentinel or a partially serialized object.
export function verifyPacingSample(sample) {
  const intervals = [[0,5],[5,15],[15,45],[0,45]];
  if (![sample?.audioMs,sample?.wallMs].every(n => Number.isFinite(n) && n >= 45000) ||
      !Array.isArray(sample.windows) || sample.windows.length !== 3 ||
      ![...sample.windows,sample.total].every((row,i) =>
        row?.fromSeconds === intervals[i][0] && row.toSeconds === intervals[i][1] &&
        [row.fields,row.fresh,row.nonSilent].every(n => Number.isSafeInteger(n) && n >= 0) &&
        [row.guestMs,row.uncoveredMs,row.worstGapMs,row.longestFreshMs].every(n => Number.isFinite(n) && n >= 0)) ||
      !sample.total.nonSilent || !sample.total.fresh || !sample.total.guestMs ||
      ['fields','fresh'].some(key => sample.windows.reduce((n,r) => n+r[key],0) !== sample.total[key]) ||
      Math.abs(sample.windows.reduce((n,r) => n+r.uncoveredMs,0)-sample.total.uncoveredMs) > 0.021)
    throw Error('Incomplete pacing sample');
}

// Serialized into the player. Bound audio by its own clock and VI and
// presentation by the browser clock. Neither clock substitutes for the
// other during a stall. No additional sync, input, capture or audio pull.
export function beginPacing() {
  const core = window.EJS_emulator.Module;
  const {presentation} = core;
  const {stats} = presentation;
  const clock = core.AL?.currentCtx?.audioCtx;
  const start = clock?.currentTime;
  const now = () => performance.timeOrigin + performance.now();
  const origin = now();
  const frames = [];
  let vi,detach,timer,interrupted = false;
  const interrupt = () => { interrupted = true; };
  function close() {
    clearTimeout(timer);
    clock?.removeEventListener('statechange',interrupt);
    document.removeEventListener('visibilitychange',interrupt);
    window.removeEventListener('pagehide',close);
    delete window.finishPacing;
    vi?.stop();
    detach?.();
  }
  function check() {
    if (interrupted || !clock || document.hidden || window.EJS_emulator?.Module !== core ||
        core.AL?.currentCtx?.audioCtx !== clock || clock.state !== 'running' ||
        core.presentation !== presentation || !stats.active || !stats.direct ||
        stats.epoch !== 1 || stats.appliedEpoch !== 1)
      throw Error('Interrupted pacing window');
  }
  const round = n => Math.round(n*100)/100;
  function report(fields,intervals,a,b) {
    const from = origin+a*1000, to = origin+b*1000;
    const rows = fields.filter(f => f.at >= from && f.at < to);
    const first = rows[0], last = rows.at(-1);
    const span = rows.length ? last.at-first.at : 0;
    const guest = rows.length >= 2 ? (last.ticks-first.ticks)/486000 : 0;
    const inside = frames.filter(f => f.at >= from && f.at < to);
    const pictures = window.pacingPictures({from,to,frames:inside});
    const fresh = inside.find(f => f.kind === 'new');
    const audio = window.enduranceCoverage({from:start+a,to:start+b,intervals});
    let firstSignal = Infinity;
    for (const {at,end,signal} of intervals)
      if (signal && end > at && end > start+a && at < start+b)
        firstSignal = Math.min(firstSignal,Math.max(at,start+a));
    return {fromSeconds:a,toSeconds:b,fields:rows.length,viSpanMs:round(span),
      firstViMs:first ? round(first.at-from) : null,guestMs:round(guest),
      viSpeedPercent:span > 0 ? round(100*guest/span) : null,
      fresh:pictures.new,firstFreshMs:fresh ? round(fresh.at-from) : null,longestFreshMs:pictures.longestMs,
      firstSignalMs:Number.isFinite(firstSignal) ? round(1000*(firstSignal-(start+a))) : null,
      leadP05Ms:audio.leadP05Ms,leadP50Ms:audio.leadP50Ms,leadP95Ms:audio.leadP95Ms,
      nonSilent:audio.nonSilent,uncoveredMs:audio.uncoveredMs,worstGapMs:audio.worstGapMs};
  }
  // Playwright checks the predicate's truthiness before awaiting its
  // result. Return a literal false until both clocks have reached 45 s.
  function finish() {
    try {
      check();
      const wallMs = now()-origin, audioMs = (clock.currentTime-start)*1000;
      if (![wallMs,audioMs].every(Number.isFinite) || Math.abs(wallMs-audioMs) > 250)
        throw Error('Pacing clock drift');
      if (Math.min(wallMs,audioMs) < 45000) return false;
      return drain(wallMs,audioMs);
    } catch (error) {
      close();
      throw error;
    }
  }
  async function drain(wallMs,audioMs) {
    try {
      const {fields} = vi.finish();
      await presentation.flush();
      check();
      const intervals = window.scheduledAudio(clock);
      const sample = (a,b) => report(fields,intervals,a,b);
      const total = sample(0,45);
      const windows = [sample(0,5),sample(5,15),sample(15,45)];
      if (!total.nonSilent || !total.fresh || !total.viSpanMs || !windows.at(-1).viSpanMs)
        throw Error('Missing resumed playback');
      return {wallMs:round(wallMs),audioMs:round(audioMs),windows,total};
    } finally {
      close();
    }
  }
  try {
    check();
    clock.addEventListener('statechange',interrupt);
    document.addEventListener('visibilitychange',interrupt);
    window.addEventListener('pagehide',close);
    vi = window.beginTransitionVi(core,{resume:true});
    detach = presentation.observe((kind,at) => {
      if (frames.length >= 8192 || !Number.isFinite(at)) interrupt();
      else frames.push({kind,at});
    });
    timer = setTimeout(close,60000);
    window.finishPacing = finish;
  } catch {
    // A failed observer must not prevent the normal acknowledgement.
    close();
    window.finishPacing = () => { throw Error('Pacing observation unavailable'); };
  }
}
