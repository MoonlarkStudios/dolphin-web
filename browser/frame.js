import {AudioController} from './devices/audio.js';
import {BUTTONS, inputStateFromPressed, readGamepadInput} from './devices/input.js';
import {connect, resetReplay} from './control.js';
import {createReplay} from './devices/host.js';
import {INPUT_STATE_SLOT_COUNT, writeInputStateSnapshot} from './devices/input-transport.js';

window.bootDolphin = async (file, renderer, storage, fail) => {
  if (renderer !== 'webgpu' || !navigator.gpu)
    throw Error('Requested renderer unavailable: the direct host requires WebGPU.');
  const display = document.querySelector('canvas');
  const input = new Int32Array(new SharedArrayBuffer(INPUT_STATE_SLOT_COUNT * 4));
  const audio = new AudioController();
  const worker = new Worker(new URL('./worker.js', import.meta.url), {type:'module'});
  let frame, gpu, previous, images = 0, inputGeneration = 0;
  const {send, shutdown, fatal} = connect(worker, metrics => {
    const now = performance.now();
    const frames = gpu.stats.frames;
    const scale = previous && now > previous.now && metrics.speedPercent ? 1000 / (now - previous.now) : 0;
    frame = {...metrics, newFramesPerSecond:scale ? (images - previous.images) * scale : null,
      presentationsPerSecond:scale ? (frames - previous.frames) * scale : 0};
    previous = {now, images, frames};
  }, message => {
    void dispose();
    fail(message, true);
  });
  // Create replay directly under the window so Chromium supplies its display
  // clock. The engine worker only relays the initial shared ring descriptor.
  worker.addEventListener('message', async ({data}) => {
    if (data.warning) fail('Save sync failed: ' + data.warning);
    try {
      if (data.restored) return resetReplay(gpu, data.restored);
      if (!data.memory) return;
      gpu = createReplay(new Uint8Array(data.memory), [worker], fatal, {display, diagnostics:true});
      const features = await gpu.ready;
      gpu.observe(kind => { if (kind === 'new') ++images; });
      worker.postMessage({features});
    } catch (error) { fatal(error); }
  });
  function dispose() {
    shutdown();
    gpu?.stop();
    audio.stopPump();
    audio.stopWorkletWatchdog();
    if (audio.context && audio.context.state !== 'closed') return audio.context.close();
  }
  try {
    await send('boot', {file, storage, input});
    audio.setTransportBridge(async config => {
      const result = await send('audio', config);
      if (!config.enabled) fatal(Error('Dolphin audio worklet stopped'));
      return result;
    });
  } catch (error) {
    await dispose();
    throw error;
  }

  return {
    metrics() {
      return {...frame, audioRunning:!audio.muted && audio.activeTransport === 'worklet' && audio.context?.state === 'running',
        audioUnderruns:audio.causalTelemetry().underrunCount};
    },
    setPad(port, pad) {
      let state = {connected:false};
      if (pad !== null) {
        const buttons = new Set(pad.buttons);
        for (const key of buttons) if (!Object.hasOwn(BUTTONS, key)) throw RangeError('Unknown GameCube button.');
        const physical = pad.gamepad && readGamepadInput(pad.gamepad).state;
        state = inputStateFromPressed(buttons, physical);
      }
      writeInputStateSnapshot(input, {...state, inputGeneration:++inputGeneration}, port);
    },
    async mute(muted) {
      await audio.setMuted(muted);
      if (!muted && (audio.context?.state !== 'running' || audio.activeTransport !== 'worklet')) {
        await audio.setMuted(true);
        throw Error('Enable the 48 kHz AudioWorklet from a user gesture.');
      }
    },
    pause:() => send('pause'),
    resume:() => send('resume'),
    save:slot => send('save', {slot}),
    load:slot => send('load', {slot}),
    exportState:() => send('export'),
    importState:bytes => send('import', {bytes}, [bytes]),
    flush:() => send('flush'),
    async stop() {
      try { await send('stop'); }
      finally { await dispose(); }
    }
  };
};
