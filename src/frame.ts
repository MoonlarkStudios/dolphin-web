import { EmulatorHost } from './src/core-host.js';
import { AudioController } from './src/audio.js';
import { BUTTONS, inputStateFromPressed, readGamepadInput } from './src/input.js';
import type { Boot, Metrics } from './session.js';

// The upstream host derives configuration and asset URLs from window.location.
// A dedicated frame also scopes its workers, page listeners, timers and storage lock.
const boot: Boot = async (file, renderer, storage, fail) => {
  if (renderer === 'webgpu' && !('gpu' in navigator && navigator.gpu)) {
    throw new Error('Requested renderer unavailable: WebGPU is missing.');
  }
  const canvas = document.querySelector('canvas');
  if (!canvas) throw new Error('Missing runtime canvas.');
  const audio = new AudioController();
  let status = '';
  let frame: Omit<Metrics, 'audioUnderruns' | 'audioRunning'> = {
    speedPercent: 0, gameImagesPerSecond: null, newFramesPerSecond: null,
    presentationsPerSecond: 0, ticks: 0
  };
  const host = new EmulatorHost({
    canvas,
    onStatus(text) { status = text; },
    onGpuDeviceLost(event) { fail('GPU lost: ' + event.reason); },
    onFrame(info) {
      frame = {
        speedPercent: info.gameSpeed, gameImagesPerSecond: info.xfbCopiesPerSec,
        newFramesPerSecond: info.newFramesPerSec, presentationsPerSecond: info.presentationFps,
        ticks: info.coreTicks
      };
    }
  });
  const { adapter } = host;
  const game = await host.mountFile(file);
  if (host.videoFallback || host.videoBackend !== (renderer === 'webgpu' ? 'WebGPU-Real' : 'Software Renderer')) {
    throw new Error('Requested renderer unavailable: ' + (host.videoFallback?.reason || host.videoBackend));
  }
  // The original page substitutes a demo on adapter failure. An embed must fail.
  if (host.mode !== 'dolphin' || !adapter.loaded || !game.fullCore || !game.coreBoot?.accepted) {
    throw new Error('Disc boot failed: ' + status);
  }
  if (storage === 'browser' && adapter.userData?.mode !== 'writer') {
    throw new Error('Browser saves unavailable: ' + (adapter.userData?.reason || 'no write access'));
  }
  adapter.worker.addEventListener('error', event => fail(event.message || 'Dolphin worker failed.'));
  audio.setSource(frames => host.mixAudio(frames));
  audio.setTransportBridge(config => host.configureAudioWorklet(config));
  audio.mixerBufferMs = host.audioBufferMs || 80;
  host.setAudioMuted(true);
  host.start();
  // BootDisc can accept a request before it has executed any guest code.
  while (!(frame.ticks > 0)) await new Promise(resolve => setTimeout(resolve, 25));
  return {
    metrics() {
      return { ...frame, audioUnderruns: audio.causalTelemetry().underrunCount,
        audioRunning: !audio.muted && audio.context?.state === 'running' };
    },
    setPad(port, pad) {
      if (pad === null) {
        if (!host.connectPad(port, false)) throw new Error('Failed to disconnect controller.');
        return;
      }
      const buttons = new Set(pad.buttons);
      for (const key of buttons) {
        if (!Object.hasOwn(BUTTONS, key)) throw new RangeError('Unknown GameCube button.');
      }
      const state = pad.gamepad ? readGamepadInput(pad.gamepad).state : undefined;
      if (!host.setPad(port, inputStateFromPressed(buttons, state))) throw new Error('Controller unavailable.');
    },
    async mute(muted) {
      await audio.setMuted(muted);
      if (!muted && audio.context?.state !== 'running') {
        await audio.setMuted(true);
        throw new Error('Enable audio from a user gesture.');
      }
      host.setAudioMuted(muted);
    },
    async pause() {
      const { persisted } = await adapter.lifecycle('pause');
      if (persisted?.error) fail('Save flush failed: ' + persisted.error);
    },
    async resume() { await adapter.lifecycle('resume'); },
    async save(slot) {
      const result = await adapter.request('saveState', { slot });
      if (!result.saved) throw new Error(result.error || 'Slot save failed.');
      if (result.persisted?.error) throw new Error(result.persisted.error);
      return result.persisted?.persistent === true;
    },
    async load(slot) {
      const result = await adapter.request('loadState', { slot });
      if (!result.loaded) throw new Error(result.error || 'Slot load failed.');
    },
    async exportState() {
      const result = await adapter.saveStateFile();
      if (!result.saved || !result.bytes?.byteLength) throw new Error(result.error || 'State export failed.');
      return result.bytes;
    },
    async importState(bytes) {
      const result = await adapter.loadStateFile(bytes);
      if (!result.loaded) throw new Error(result.error || 'State import failed.');
    },
    async flush() { return (await adapter.flushUserData()).persistent === true; },
    async stop() {
      audio.stopPump();
      audio.stopWorkletWatchdog();
      try {
        const result = await adapter.stop();
        if (result.persistError) throw new Error(result.persistError);
      } finally {
        adapter.worker.terminate();
        await audio.context?.close();
      }
    }
  };
};

Object.assign(window, { bootDolphin: boot });
