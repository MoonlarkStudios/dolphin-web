// SPDX-License-Identifier: GPL-2.0-or-later
// Playwright runs these functions in the demo page. Keep the raw save in a
// separate call so the window sampler can't retain its backing buffers.
export async function restoreGame({display = false, deliveryProbe = false} = {}) {
  const e = window.EJS_emulator;
  const c = e.Module;
  if (!e.started || e.getCore() !== 'dolphin' || !window.EJS_dolphinWebGPU?.worker ||
      Boolean(window.EJS_dolphinDiagnostics) !== display || Boolean(window.enduranceDisplay) !== display ||
      c._DolphinGuestRefill ||
      [c._DolphinGuestAudioProduction, c._DolphinGuestService, c._DolphinGuestServiceStats]
        .some(hook => deliveryProbe ? typeof hook !== 'function' : hook !== undefined))
    throw Error('Unexpected Dolphin worker configuration');
  const {identifyDisc} = await import('/disc.js');
  const id = await identifyDisc(document.querySelector('footer input[type=file]').files[0]);
  const input = document.querySelector('#save');
  const payload = new Uint8Array(await input.files[0].arrayBuffer());
  input.remove();
  if (new TextDecoder().decode(payload.subarray(0, 6)) !== id) throw Error('Save and disc differ');
  // Wrap the same raw checkpoint as benchmark.mjs in libretro/core.cpp's StateHeader.
  const data = new Uint8Array(28 + payload.length);
  data.set(new TextEncoder().encode('aff2fd53-1'));
  data.set(payload.subarray(0, 6), 16);
  new DataView(data.buffer).setUint32(24, payload.length, true);
  data.set(payload, 28);
  const {stats} = c.presentation;
  const epoch = stats.epoch + 1;
  const previous = c._GetLastLoadedCheckpointGeneration();
  function restore() {
    e.gameManager.loadState(data);
    return performance.now() + 30000;
  }
  // A generation read drains the worker. On request, defer all such
  // reads until the passive audio sample has finished.
  const deadline = window.restoreWithAudioPrefix ? await window.restoreWithAudioPrefix(restore) : restore();
  while (stats.appliedEpoch !== epoch || c._GetLastLoadedCheckpointGeneration() === previous) {
    if (performance.now() > deadline) throw Error('Save restore was not acknowledged');
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  if (stats.epoch !== epoch) throw Error('Unexpected restore count');
}

// Sample the actual transferred canvas. Ordinary playback deliberately sends
// no per-swap messages. A changed sample cannot measure a frame rate.
export function startGameplay(windowCount) {
  // Some Emscripten paths throw a string. Keep the exact operation even
  // when the original exception carries no stack. Never retry the call.
  function probe(label, read) {
    try { return read(); }
    catch (error) { throw Error('[endurance:' + label + '] ' + (error?.stack ?? error)); }
  }
  const e = window.EJS_emulator;
  const {Module:c, gameManager:m, canvas} = e;
  const {stats} = c.presentation;
  const {epoch} = stats;
  const checkpoint = () => probe('checkpoint-fence', () => c._GetLastLoadedCheckpointGeneration());
  const generation = checkpoint();
  const audio = c.AL.currentCtx.audioCtx;
  let interrupted = false;
  const interrupt = () => interrupted = true;
  audio.addEventListener('statechange', interrupt);
  document.addEventListener('visibilitychange', interrupt);
  const surface = new OffscreenCanvas(80, 60);
  const ctx = surface.getContext('2d', {willReadFrequently:true});
  let previous;
  function changed(second) {
    ctx.drawImage(canvas, 0, 0, 80, 60);
    const prior = previous;
    previous = ctx.getImageData(0, 0, 80, 60).data;
    if (!prior) return false;
    let pixels = 0;
    for (let i = 0; i < prior.length; i += 4) {
      const delta = Math.abs(prior[i] - previous[i]) + Math.abs(prior[i+1] - previous[i+1])
        + Math.abs(prior[i+2] - previous[i+2]);
      if (delta > 6 && ++pixels >= 8) break;
    }
    const motion = pixels >= 8;
    display?.sample(prior, previous, motion, second);
    return motion;
  }
  // mallinfo takes the allocator lock. Use one three-word buffer and
  // read it only after the same successful field fence as the SI poll.
  let ptr;
  function heap() {
    ptr ??= c._malloc(12);
    if (!Number.isSafeInteger(ptr) || ptr <= 0 || ptr % 4 || ptr + 12 > c.HEAPU8.byteLength ||
        c._DolphinWeb_HeapStats(ptr, 3) !== 3)
      throw Error('Missing Wasm allocator stats');
    const words = c.HEAPU32, i = ptr / 4;
    return {wasmAllocated:words[i], wasmFree:words[i+1], wasmTop:words[i+2]};
  }
  // Only the 30-second boundaries drain in-flight fields. Read the GameCube
  // SI state here, downstream of both the frontend and the input adapter.
  function snapshot() {
    if (!e.started || !stats.active || !stats.direct || stats.readbacks ||
        (!window.enduranceDisplay && stats.frames) ||
        Boolean(window.EJS_dolphinDiagnostics) !== Boolean(window.enduranceDisplay) ||
        stats.epoch !== epoch || stats.appliedEpoch !== epoch || !canvas.isConnected ||
        document.hidden || getComputedStyle(canvas).visibility !== 'visible' ||
        e.muted || interrupted || audio.state !== 'running' || c.AL.currentCtx?.audioCtx !== audio ||
        checkpoint() !== generation || !probe('field-fence', () => c._DolphinWeb_SyncField()))
      throw Error('Worker, display, restore or audio continuity lost');
    const {state, modules, chained} = probe('regions', () => c.dolphinRegions());
    if (state !== 'ready' || !(modules > 0) || !Number.isSafeInteger(chained))
      throw Error('Optimized regions unavailable');
    const ticks = probe('ticks', () => (c._GetCoreTicksHigh() >>> 0) * 2**32 + (c._GetCoreTicksLow() >>> 0));
    const driver = probe('audio', () => JSON.parse(c.UTF8ToString(c._DolphinWeb_AudioStats())));
    const video = probe('video', () => c.UTF8ToString(c._GetVideoStats()));
    const a = !!(parseInt(video.match(/ buttons:([0-9a-f]+)/i)?.[1], 16) & 0x100);
    const x = Number(video.match(/ stick:(\d+),/)?.[1]);
    const memory = probe('heap', heap);
    return {at:performance.now(), sound:audio.currentTime, ticks, driver, chained, modules, a, x, memory};
  }
  function steer(x) {
    m.simulateInput(0, 16, x > 0 ? 32767 : 0);
    m.simulateInput(0, 17, x < 0 ? 32767 : 0);
  }
  let before = snapshot();
  const display = window.enduranceDisplay?.(c, canvas);
  const start = before.at;
  // Boot and restore audio predates the interval. Keep any tail still playing.
  const prune = to => {
    const list = window.scheduledAudio(audio);
    let keep = 0;
    for (const item of list) if (item.end > to) list[keep++] = item;
    list.length = keep;
  };
  window.audioRestoreBaseline?.(before.sound);
  prune(before.sound);
  probe('button', () => m.simulateInput(0, 8, 1));
  let lastChange = start, nextSecond = 1;
  window.enduranceWindow = async index => {
    const direction = index % 2 ? -1 : 1;
    let samples = 0, changes = 0, longest = 0;
    let steering;
    // Reverse each 30-second pattern so the expected SI stick alternates.
    // Absolute deadlines keep CDP/memory sampling inside continuous play.
    for (const [step, x] of [0, -direction, 0, direction].entries()) {
      if (index === 2 && step === 1 && window.finishTransition) {
        // Bracket the existing two axis updates on the presentation clock.
        // These timestamps do not tell us when the guest polled its input.
        const deadline = performance.timeOrigin + (start + (nextSecond - 1) * 1000);
        const before = performance.timeOrigin + performance.now();
        probe('stick', () => steer(x));
        steering = {deadline,before,after:performance.timeOrigin + performance.now()};
      } else probe('stick', () => steer(x));
      const end = index * 30 + [5, 12, 21, 30][step];
      while (nextSecond <= end) {
        const target = start + nextSecond++ * 1000;
        while (performance.now() < target)
          await new Promise(resolve => setTimeout(resolve, target - performance.now()));
        if (performance.now() - target >= 1000) continue;
        ++samples;
        longest = Math.max(longest, performance.now() - lastChange);
        if (probe('canvas', () => changed(nextSecond - 1))) {
          ++changes;
          lastChange = performance.now();
        }
      }
    }
    const after = snapshot();
    const regionTrial = index === 0 ? window.finishRegionTrial?.() : undefined;
    const seconds = (after.at - before.at) / 1000;
    const intervals = window.scheduledAudio(audio);
    const coverage = probe('schedule', () => window.enduranceCoverage({from:before.sound, to:after.sound, intervals}));
    const trace = index === 0 ? window.finishAudioRestore?.(after.sound) : undefined;
    const transition = window.finishTransition?.(after.sound, intervals, steering);
    prune(after.sound);
    const driver = {};
    for (const key of ['submitted','rejected','restarts','resets','suspended'])
      driver[key] = after.driver[key] - before.driver[key];
    const result = {
      seconds, wallSeconds:(after.at - start) / 1000,
      speedPercent:100 * (after.ticks - before.ticks) / (486000000 * seconds),
      chained:after.chained - before.chained, memory:after.memory,
      input:{a:after.a, x:after.x, expectedX:128 + direction * 101},
      video:{samples, changes, longestUnchangedMs:Math.round(Math.max(longest, after.at - lastChange))},
      ...(display && {display:display.finishWindow()}),
      ...(trace && {trace}),
      ...(transition && {transition}),
      ...(regionTrial && {regionTrial}),
      audio:{...coverage, driver}
    };
    if (index + 1 === windowCount) {
      display?.stop();
      probe('free', () => c._free(ptr));
      audio.removeEventListener('statechange', interrupt);
      document.removeEventListener('visibilitychange', interrupt);
      delete window.enduranceWindow;
    }
    before = after;
    return result;
  };
  return {epoch, modules:before.modules, audioRate:audio.sampleRate,
    wasmBytes:c.HEAPU8.byteLength, memory:before.memory};
}
