// The only owner of the Emscripten module and its device bindings.
import createEngine from './engine.js';
import {INPUT_PORT_COUNT, readInputStateSnapshot} from './devices/input-transport.js';
import {AudioPcmProducer} from './devices/audio-pcm-producer.js';
import {probeRelaxedMadd} from './devices/relaxed-madd-probe.js';
import {readHeadroomStats, xfbCopiesPerSec} from './devices/occupancy-stats.js';
import {readDiscHeader} from './disc.js';
import {openStorage} from './storage.js';
import {beginRegions} from './region-build.js';

export async function boot({file, input, storage}, renderer, fatal, busy) {
  const core = await createEngine({onAbort:reason => fatal(Error(String(reason)))});
  core._DolphinWeb_SetFusedMadd(Number(probeRelaxedMadd() === 'fused'));
  function check(status) {
    if (!status) return;
    const error = Error('Dolphin engine status ' + status);
    // Only an explicitly rejected command can be retried on this module.
    if (status !== 3) fatal(error);
    throw error;
  }
  const {fileName, id} = await readDiscHeader(file);
  const {FS, HEAPU8} = core;
  postMessage({memory:HEAPU8.buffer});
  const features = await renderer;
  for (const thread of [...core.PThread.runningWorkers, ...core.PThread.unusedWorkers]) {
    thread.addEventListener('message', ({data}) => {
      if (data?.type === 'webgpu-cmd-ring') postMessage(data);
    });
  }
  check(core._browser_init(features));
  const files = await openStorage(core, storage, id, check);
  FS.mkdir('/disc');
  FS.mount(core.WORKERFS, {blobs:[{name:fileName, data:file}]}, '/disc');
  const path = new TextEncoder().encode('/disc/' + fileName + '\0');
  const ptr = core._malloc(path.length);
  if (!ptr) throw Error('Cannot allocate the disc path');
  try {
    HEAPU8.set(path, ptr);
    check(await core._browser_boot(ptr));
  } finally { core._free(ptr); }
  if (core.UTF8ToString(core._browser_id()) !== id) throw Error('Disc identity changed');
  const regions = beginRegions?.(core, file, busy);

  const mixer = {
    heapU8:HEAPU8, audioBuffer:core._browser_samples, audioBufferFrames:() => 2048,
    audioChannels:core._AudioChannels, audioSampleRate:core._AudioSampleRate,
    audioQueuedMs:core._DolphinWeb_AudioQueuedMs, audioQueuedFifoMs:core._DolphinWeb_AudioQueuedFifoMs,
    mixAudio(frames) {
      check(core._browser_mix(frames));
      return core._browser_count();
    }
  };
  const producer = new AudioPcmProducer({
    api:() => mixer,
    setTimer:(fn, delay) => setInterval(() => { if (!busy()) fn(); }, delay)
  });
  let muted = true, paused = false, restoredTicks;
  const consumed = new Uint32Array(INPUT_PORT_COUNT);
  const frequency = core._GetCoreTicksPerSecond();
  const stats = core._DolphinWeb_HeadroomStats;
  stats(0);
  let previous;

  function metrics() {
    const ticks = restoredTicks ?? core._browser_ticks();
    const now = performance.now();
    const headroom = readHeadroomStats(HEAPU8.buffer, stats(-1) >>> 0);
    const ms = now - previous?.now;
    const valid = previous && ms > 0 && ticks >= previous.ticks && !paused;
    const sample = {ticks,
      speedPercent:valid ? Math.round((ticks - previous.ticks) * 100000 / (frequency * ms)) : 0,
      gameImagesPerSecond:valid ? xfbCopiesPerSec(previous.headroom, headroom, ms) : null};
    previous = {now, ticks, headroom};
    return regions ? {...sample, regions:regions.metrics()} : sample;
  }

  return {
    deadline:core._browser_deadline,
    metrics,
    get paused() { return paused; },
    field() {
      check(core._browser_wait());
      for (let port = 0; port < INPUT_PORT_COUNT; ++port) {
        const {snapshot:p} = readInputStateSnapshot(input, {port});
        if (!p || consumed[port] === p.inputGeneration) continue;
        check(core._browser_pad(port, p.inputGeneration, p.connected, p.mask, p.stickX, p.stickY,
          p.cStickX, p.cStickY, p.triggerLeft, p.triggerRight, p.analogA, p.analogB));
        consumed[port] = p.inputGeneration;
      }
      check(core._browser_step());
      restoredTicks = undefined;
      producer.refill();
      files.sync(performance.now(), warning => postMessage({warning}));
    },
    async command(command, args) {
      if (command === 'audio') {
        muted = args.muted;
        if (!args.enabled) {
          producer.stop();
          return {active:false};
        }
        // Let the mixer stretch slow fields. Capping refills to the queued
        // guest samples can starve the worklet during a blocking VI wait.
        return producer.install(args.sab, {...args, rateControl:false, muted:muted || paused});
      }
      if (command === 'stop') regions?.close();
      await files.settle();
      check(core._browser_drain());
      producer.setMuted(true);
      try {
        switch (command) {
          case 'pause':
            await files.flush();
            paused = true;
            break;
          case 'resume': paused = false; break;
          case 'save': return await files.save(args.slot);
          case 'export': return await files.exportState();
          case 'flush': return await files.flush();
          case 'load':
          case 'import':
            await files.restore(args);
            restoredTicks = (core._GetLastLoadedCoreTicksHigh() >>> 0) * 2 ** 32 +
              (core._GetLastLoadedCoreTicksLow() >>> 0);
            postMessage({restored:true});
            break;
          case 'stop':
            producer.stop();
            try { await files.stop(); }
            finally { FS.unmount('/disc'); }
            break;
          default: throw Error('Unknown browser command');
        }
      } finally {
        previous = undefined;
        if (command !== 'stop') producer.setMuted(muted || paused);
      }
    }
  };
}
