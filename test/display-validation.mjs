// SPDX-License-Identifier: GPL-2.0-or-later
// Serialized into the split replay worker. Keep only unresolved scopes. Never
// wait inside a drain or change the promise observed by the renderer.
function validationTracker() {
  const pending = new Set();
  let open = 0, scopes = 0, failed = false;
  return {
    fail() { failed = true; },
    push(device) {
      device.pushErrorScope('validation');
      ++open;
    },
    pop(device) {
      const result = device.popErrorScope();
      if (--open < 0) failed = true;
      ++scopes;
      pending.add(result);
      const done = error => {
        if (error !== null) failed = true;
        pending.delete(result);
      };
      result.then(done, () => done(true));
      return result;
    },
    async barrier() {
      // Snapshot the set before awaiting. The worker may submit more frames
      // while Chromium resolves these promises. Never chase later submissions.
      const count = scopes;
      if (open) failed = true;
      await Promise.allSettled(pending);
      return !failed && count > 0 ? count : 0;
    }
  };
}

// Apply only after recoverSplit. The staged decoder uses one render encoder
// and two pipeline validation sites. Refuse missing, moved or extra calls.
export function traceValidation(source) {
  function replace(needle, replacement, count = 1) {
    if (source.split(needle).length !== count + 1) throw Error('Unexpected replay validation source: ' + needle);
    source = source.replaceAll(needle, () => replacement);
  }
  for (const [obj, count] of [['dev', 1], ['renderGpu.device', 2]]) {
    replace(obj + '.pushErrorScope("validation");', 'splitValidation.push(' + obj + ');', count);
    replace(obj + '.popErrorScope()', 'splitValidation.pop(' + obj + ')', count);
  }
  if (/\.(push|pop)ErrorScope\b/.test(source)) throw Error('Unobserved replay validation scope');
  const record = 'function recordRendererError(kind, message) {';
  replace(record, record + '\n  splitValidation.fail();');
  replace('catch (e) { splitFailed = true; }', 'catch (e) { splitFailed = true; splitValidation.fail(); }');
  const marker = "case 'presentation-barrier':";
  replace(marker, `case 'split-validation': {
        const scopes = await splitValidation.barrier();
        const valid = direct && reportSwaps && !stopped && !wgpuReplayFatal &&
          !self._webGpuExecErr && !self._wgValErr;
        data.reply.postMessage(valid ? scopes : 0);
        data.reply.close();
        break;
      }
      ${marker}`);
  return source + '\nconst splitValidation = (' + validationTracker.toString() + ')();\n';
}

// Run once via page.evaluate after the measured window. A private reply port
// keeps the diagnostic out of both the player's and the profiler's event stream.
export async function validateReplayWorker() {
  const worker = document.querySelector('#view iframe').contentWindow.replayWorker;
  if (!worker) throw Error('Missing direct replay worker');
  const {port1, port2} = new MessageChannel();
  let timer;
  try {
    const scopes = await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(Error('Replay validation timed out')), 5000);
      port1.onmessage = event => resolve(event.data);
      worker.postMessage({type:'split-validation', reply:port2}, [port2]);
    });
    if (!Number.isSafeInteger(scopes) || scopes <= 0) throw Error('Replay validation failed');
    return scopes;
  } finally {
    clearTimeout(timer);
    port1.close();
    port2.close();
  }
}
