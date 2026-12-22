// SPDX-License-Identifier: GPL-2.0-or-later
// Serialized by Playwright for transition and first-restore diagnostics.
// Do not arm capture or fence the CPU.
export function installTransitionVi() {
  window.beginTransitionVi = (core,{resume = false} = {}) => {
    const capacity = 8192, timeoutMs = resume ? 60_000 : 45_000;
    const now = () => performance.timeOrigin + performance.now();
    const ptr = core._DolphinWeb_HarnessViRing() >>> 0;
    const buffer = core.HEAPU8.buffer;
    if (window.EJS_emulator?.Module !== core || document.hidden ||
        !ptr || ptr % 8 || core._DolphinWeb_HarnessViRingCapacity() !== capacity ||
        !(buffer instanceof SharedArrayBuffer) || ptr + capacity * 32 > buffer.byteLength ||
        core._DolphinWeb_HarnessEnabled() !== 0 || core._DolphinWeb_HarnessCaptureState() !== 0)
      throw Error('Invalid or busy transition VI ring');

    const words = new Uint32Array(buffer,ptr,capacity * 8);
    const view = new DataView(buffer,ptr,words.byteLength);
    const generation = core._DolphinWeb_HarnessLoadGeneration() >>> 0;
    const head = core._DolphinWeb_HarnessViRingHead() >>> 0;
    const from = now();
    let active = true;
    const timer = setTimeout(stop,timeoutMs);
    window.addEventListener('pagehide',stop);
    document.addEventListener('visibilitychange',stop);

    function stop() {
      if (!active) return;
      active = false;
      clearTimeout(timer);
      window.removeEventListener('pagehide',stop);
      document.removeEventListener('visibilitychange',stop);
      core._DolphinWeb_HarnessEnable(0);
    }

    function finish() {
      if (!active) throw Error('Transition VI observation stopped');
      try {
        if (window.EJS_emulator?.Module !== core || document.hidden ||
            core._DolphinWeb_HarnessEnabled() !== 1 || core._DolphinWeb_HarnessCaptureState() !== 0 ||
            (core._DolphinWeb_HarnessViRing() >>> 0) !== ptr)
          throw Error('Transition VI ownership changed');
      } finally {
        stop();
      }
      const end = core._DolphinWeb_HarnessViRingHead() >>> 0;
      const to = now(), count = (end - head) >>> 0;
      if (!(to > from && to - from <= timeoutMs) || count < 2 || count > capacity ||
          core._DolphinWeb_HarnessEnabled() !== 0)
        throw Error('Invalid transition VI window');

      // DolphinWebHarnessViEntry is a 32-byte seqlock record. The pthread
      // emscripten_get_now clock includes timeOrigin. GetTicks includes
      // lateness, so only the ordinal since load identifies each field.
      const fields = [];
      for (let i = 0; i < count; ++i) {
        const index = (head + i) >>> 0, slot = (index % capacity) * 8;
        const expected = (2 * index + 2) >>> 0;
        if (Atomics.load(words,slot) !== expected) throw Error('Incomplete transition VI entry');
        const at = view.getFloat64(slot * 4 + 8,true);
        const ticks = Number(view.getBigUint64(slot * 4 + 16,true));
        const vi = Atomics.load(words,slot + 6);
        const previous = fields.at(-1);
        if (Atomics.load(words,slot) !== expected || !(at >= from && at <= to) ||
            !Number.isSafeInteger(ticks) || !vi || (previous &&
              (at < previous.at || ticks <= previous.ticks || vi !== previous.vi + 1)))
          throw Error('Invalid transition VI entry');
        fields.push({at,ticks,vi});
      }
      if ((core._DolphinWeb_HarnessLoadGeneration() >>> 0) !== generation ||
          (core._DolphinWeb_HarnessViRingHead() >>> 0) !== end)
        throw Error('Unstable transition VI window');
      return {from,to,fields};
    }

    try {
      core._DolphinWeb_HarnessEnable(1);
      if (core._DolphinWeb_HarnessEnabled() !== 1) throw Error('Transition VI activation failed');
      return {finish,stop};
    } catch (error) {
      stop();
      throw error;
    }
  };
}
