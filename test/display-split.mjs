// SPDX-License-Identifier: GPL-2.0-or-later
// This function is serialized into the replay worker. Keep it self-contained.
function splitGate(enabled) {
  let pending = null;
  return {
    eligible: 0, recovered: 0, noProof: 0, nonAdjacent: 0,
    take() {
      const prior = pending;
      pending = null;
      return prior;
    },
    commit(closed, encoder, end, ring, dev, epoch) {
      if (encoder && closed?.encoder === encoder)
        pending = {next:closed.next, texture:closed.texture, end, ring, dev, epoch};
    },
    accept(prior, start, read, ring, dev, epoch, texture, safe) {
      if (!safe || !prior || !texture || prior.texture !== texture ||
          prior.ring !== ring || prior.dev !== dev || prior.epoch !== epoch) {
        ++this.noProof;
        return false;
      }
      if (prior.next !== prior.end || prior.end !== start || start !== read) {
        ++this.nonAdjacent;
        return false;
      }
      ++this.eligible;
      if (enabled) ++this.recovered;
      return enabled;
    }
  };
}

// Apply after traceQueue. Preserve the normal rejection path, including its
// counters, unless the previous drain already submitted this exact picture.
export function recoverSplit(source, enabled) {
  if (typeof enabled !== 'boolean') throw Error('Expected boolean split mode');
  function replace(needle, replacement) {
    if (source.split(needle).length !== 2) throw Error('Unexpected split replay source: ' + needle);
    source = source.replace(needle, () => replacement);
  }
  replace('epoch = data.epoch;', 'split.take(); epoch = data.epoch;');
  replace('const initialRead = read;', [
    'const initialRead = read;',
    'const priorPass = write === read ? null : split.take();',
    'let closedPass = null, splitFailed = false;'
  ].join('\n  '));
  replace('try { pass.end(); } catch (e) {}', [
    'try {',
    '  pass.end();',
    '  if (reason === "explicit" && endedFramebufferId === 0 && enc && direct &&',
    '      wgpuPresentVsync && lastBackbufferTexture && lastBackbufferTexture === wgpuVsync.current)',
    '    closedPass = {next:(recordIndex + 1) >>> 0, encoder:enc, texture:lastBackbufferTexture};',
    '} catch (e) { splitFailed = true; }'
  ].join('\n      '));
  replace('submitEnc("drain-boundary", true);', [
    'const boundaryEncoder = enc;',
    'if (submitEnc("drain-boundary", true) && !splitFailed && !wgpuReplayFatal)',
    '  split.commit(closedPass, boundaryEncoder, read, ring, dev, epoch);'
  ].join('\n      '));
  replace('if (!submittedPresent) {', [
    'if (!submittedPresent && !(lastSubmitFailureReason === "no-command-encoder" &&',
    '    split.accept(priorPass, initialRead, read, ring, dev, epoch, presentTexture,',
    '      direct && wgpuPresentVsync && presentTexture === wgpuVsync.current &&',
    '      !wgpuReplayFatal && !self._wgValErr && !self._webGpuExecErr &&',
    '      !wgpuLoadFenceActive && !hardwareInputMarkerApplied && !visualCadenceSlot))) {'
  ].join('\n          '));
  return source + '\nconst split = (' + splitGate.toString() + ')(' + enabled + ');\n';
}
