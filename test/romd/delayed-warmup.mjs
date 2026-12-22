// SPDX-License-Identifier: GPL-2.0-or-later
// Local image diagnostics only. Both arms inspect the same opportunities
// after Resume. Skipped offers never enter a queue or delay installation.
export function studyWarmup(worker, arm, read, signal) {
  let restored = false, closed = false;
  let beforeRestore = 0, awaitingAck = 0, invalid = 0, early = 0, low = 0, unavailable = 0;
  let eligible = 0, forwarded = 0;
  let firstMs = null, firstLeadMs = null;

  function close() {
    if (closed) return;
    closed = true;
    signal.removeEventListener('abort',close);
    worker.close();
  }
  if (signal.aborted) close();
  else signal.addEventListener('abort',close,{once:true});

  function restore() {
    if (restored) return close();
    restored = true;
    if (arm === 'off') worker.close();
  }

  function offer(code) {
    if (closed) return;
    if (!restored) {
      ++beforeRestore;
      return;
    }
    const sample = read();
    if (sample?.pending) {
      ++awaitingAck;
      return;
    }
    if (!Number.isFinite(sample?.elapsed) || sample.elapsed < 0) {
      ++invalid;
      return;
    }
    if (sample.elapsed < 5000) {
      ++early;
      return;
    }
    // One field of scheduled, contiguous audio at this instant. A single
    // observation cannot establish uninterrupted sound between offers.
    if (!Number.isFinite(sample.lead)) {
      ++unavailable;
      return;
    }
    if (sample.lead < 17) {
      ++low;
      return;
    }
    ++eligible;
    if (arm !== 'delayed') return;
    if (!forwarded) {
      firstMs = Math.floor(sample.elapsed);
      firstLeadMs = Math.floor(sample.lead);
    }
    ++forwarded;
    worker.offer(code);
  }
  return {restore,offer,close,completed:worker.completed,
    report:() => ({arm,restored,closed,beforeRestore,awaitingAck,invalid,early,low,unavailable,
      eligible,forwarded,firstMs,firstLeadMs})};
}

function replaceOnce(source,anchor,replacement) {
  const parts = source.split(anchor);
  if (parts.length !== 2) throw Error('Unexpected warmup study source');
  return parts.join(replacement);
}

export function warmupSource(source,arm) {
  if (!['off','delayed'].includes(arm)) throw Error('Unknown warmup arm');
  const wrapped = `const warmup = (${studyWarmup.toString()})(regionWarmup(signal),'${arm}',() => {
    const core = window.EJS_emulator?.Module;
    const stats = core?.presentation?.stats;
    if (!stats?.active || document.hidden || stats.epoch !== 1) return;
    if (stats.appliedEpoch === 0) return {pending:true};
    if (stats.appliedEpoch !== 1 || !Number.isFinite(stats.firstAppliedAt)) return;
    return {elapsed:performance.now()-stats.firstAppliedAt,lead:scheduledLeadMs(core.AL?.currentCtx)};
  },signal);`;
  const factory = replaceOnce(source,'const warmup = regionWarmup(signal);',wrapped);
  const session = replaceOnce(factory,'metrics:() => status, stopWarmup:warmup.close',
    'metrics:() => ({...status,warmupStudy:warmup.report()}), stopWarmup:warmup.restore');
  return "import {scheduledLeadMs} from './translation-pacing.js';\n" + session;
}

// The original worker can decline an offer at its byte or queue limit,
// and outstanding work is cancelled at preparation end. Count completed
// modules separately. An attempt can consume CPU even without a reply.
export function warmupEvidence(arm,{warmupStudy:s,modules,warmed,restored,warmupAnchor}) {
  const delayed = arm === 'delayed';
  if (!(delayed || arm === 'off') || !restored || !warmupAnchor || s?.arm !== arm ||
      s.restored !== true || s.closed !== true || s.invalid !== 0 || s.beforeRestore !== 0 ||
      ![modules,warmed,s.awaitingAck,s.early,s.low,s.unavailable,s.eligible,s.forwarded].every(n =>
        Number.isSafeInteger(n) && n >= 0) || !modules ||
      s.awaitingAck+s.early+s.low+s.unavailable+s.eligible !== modules ||
      s.forwarded !== (delayed ? s.eligible : 0) || warmed > s.forwarded ||
      (s.forwarded ? !Number.isSafeInteger(s.firstMs) || s.firstMs < 5000 ||
        !Number.isSafeInteger(s.firstLeadMs) || s.firstLeadMs < 17 :
        s.firstMs !== null || s.firstLeadMs !== null)) throw Error('Invalid warmup evidence');
  return {...s,completed:warmed,attempted:s.forwarded > 0,completedAny:warmed > 0};
}
