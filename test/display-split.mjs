// SPDX-License-Identifier: GPL-2.0-or-later
// This function is serialized into the replay worker. Keep it self-contained.
function splitGate(enabled) {
  let pending = null;
  function same(prior, ring, dev, epoch, texture) {
    return prior && texture && prior.texture === texture && prior.ring === ring &&
      prior.dev === dev && prior.epoch === epoch;
  }
  return {
    eligible: 0, recovered: 0, retired: 0, noProof: 0, nonAdjacent: 0,
    take() {
      const prior = pending;
      pending = null;
      return prior;
    },
    commit(closed, encoder, end, ring, dev, epoch) {
      if (encoder && closed?.encoder === encoder && closed.next === end)
        pending = {next:end, end, ring, dev, epoch, texture:closed.texture, retired:closed.retired};
    },
    // EndPassIfOpen retires resources between END_PASS and SUBMIT_PRESENT.
    // Only a contiguous sequence of verified retirements advances the cursor.
    retire(candidate, read) {
      if (candidate?.next === read) {
        candidate.next = (read + 1) >>> 0;
        candidate.retired = true;
      }
    },
    carry(prior, start, read, ring, dev, epoch, texture) {
      if (!pending && same(prior, ring, dev, epoch, texture) && prior.retired &&
          prior.end === start && start !== read && prior.next === read) {
        prior.end = read;
        pending = prior;
      }
    },
    accept(prior, start, read, ring, dev, epoch, texture, safe) {
      if (!safe || !same(prior, ring, dev, epoch, texture)) {
        ++this.noProof;
        return false;
      }
      if (prior.end !== start || prior.next !== read) {
        ++this.nonAdjacent;
        return false;
      }
      ++this.eligible;
      if (enabled) {
        ++this.recovered;
        if (prior.retired) ++this.retired;
      }
      return enabled;
    }
  };
}

// Apply after traceQueue. Preserve the normal rejection path, including its
// counters, unless an earlier drain already submitted this exact picture.
export function recoverSplit(source, enabled) {
  if (typeof enabled !== 'boolean') throw Error('Expected boolean split mode');
  function replace(needle, replacement) {
    if (source.split(needle).length !== 2) throw Error('Unexpected split replay source: ' + needle);
    source = source.replace(needle, () => replacement);
  }
  const safe = 'direct && wgpuPresentVsync && !wgpuReplayFatal && !wgpuLoadFenceActive && ' +
    '!self._wgValErr && !self._webGpuExecErr';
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
  // This is inside the tag 1/2/3 branch, after a valid table removal.
  const destroy = 'if (tag === 3) webGpuObjects.bindGroupSamplingMasks.delete(id);';
  replace(destroy, [
    destroy,
    'if ((enc ? closedPass : priorPass) && resource && resource !== wgpuVsync.current && resource.tex !== wgpuVsync.current &&',
    '    id > 0 && !pass && !pendingMappedDestroyUploads &&',
    '    wgpuUploadTransport === "queue" && ' + safe + ')',
    '  split.retire(enc ? closedPass : priorPass, read);'
  ].join('\n            '));
  replace('submitEnc("drain-boundary", true);', [
    'const boundaryEncoder = enc;',
    'if (submitEnc("drain-boundary", true) && !splitFailed && !wgpuReplayFatal)',
    '  split.commit(closedPass, boundaryEncoder, read, ring, dev, epoch);'
  ].join('\n      '));
  const publish = 'publishWgpuReadIndex(ring, read);';
  replace(publish, [
    publish,
    'if (priorPass && read === write && !pass && !enc && !closedPass && !splitFailed &&',
    '    !lastSubmitFailureReason && ' + safe + ')',
    '  split.carry(priorPass, initialRead, read, ring, dev, epoch, wgpuVsync.current);'
  ].join('\n  '));
  replace('if (!submittedPresent) {', [
    'if (!submittedPresent && !(lastSubmitFailureReason === "no-command-encoder" &&',
    '    split.accept(priorPass, initialRead, read, ring, dev, epoch, presentTexture,',
    '      presentTexture === wgpuVsync.current && !hardwareInputMarkerApplied &&',
    '      !visualCadenceSlot && ' + safe + '))) {'
  ].join('\n          '));
  return source + '\nconst split = (' + splitGate.toString() + ')(' + enabled + ');\n';
}
