import { readDiscHeader } from '/disc.js';

const input = document.querySelector('input');
const open = document.querySelector('#open');
const renderer = document.querySelector('#renderer');
const status = document.querySelector('output');
open.onclick = () => input.click();
input.onchange = async () => {
  const file = input.files[0];
  if (!file) return;
  if (!crossOriginIsolated || !WebAssembly.Suspending || !document.createElement('canvas').getContext('webgl2')) {
    status.textContent = 'Requires cross-origin isolation, WebGL 2 and WebAssembly JSPI.';
    return;
  }
  open.disabled = true;
  let header;
  try {
    header = await readDiscHeader(file);
  } catch (error) {
    status.textContent = error.message;
    input.value = '';
    return;
  } finally {
    open.disabled = false;
  }

  const url = URL.createObjectURL(file);
  renderer.disabled = true;
  const worker = renderer.value === 'webgpu-worker';
  const direct = worker || renderer.value === 'webgpu';
  const webgpu = direct || renderer.value === 'webgpu-readback';
  let loading = true;
  const fail = error => {
    if (!loading) return;
    loading = false;
    URL.revokeObjectURL(url);
    window.EJS_emulator?.Module?.presentation?.stop();
    status.textContent = 'Startup failed. Close the player to try another disc.';
    if (webgpu && error instanceof Error) {
      console.error(error);
      status.textContent = 'Startup failed. WebGPU unavailable. Close and try Software.';
    }
  };
  const stop = (message, lostGPU = false) => {
    const emulator = window.EJS_emulator;
    // The stopped core has no game to save or restart on beforeunload.
    emulator.started = false;
    document.querySelector('#game').inert = true;
    status.textContent = message;
    if (lostGPU) return emulator.Module.retireDolphin();
    emulator.Module.pauseMainLoop();
    emulator.Module.presentation?.stop();
  };
  if (webgpu) {
    const start = async ({Module:runtime, canvas, gameManager}) => {
      try {
        const {startDolphinGPU, capturePNG} = await import('/data/cores/dolphin-webgpu/host.js');
        // Use the same machine-specific rounding probe as the pinned
        // standalone worker. Unsupported or ambiguous results stay scalar.
        const {probeRelaxedMadd} = await import('/data/cores/dolphin-webgpu/relaxed-madd-probe.js');
        runtime._DolphinWeb_SetFusedMadd(Number(probeRelaxedMadd() === 'fused'));
        if (direct) {
          // RetroArch's ResizeObserver requires a nonzero DOM surface even
          // when the worker is responsible for all visible output.
          runtime.canvas.style.cssText = 'position:absolute;visibility:hidden;width:4px;height:3px';
          canvas.after(runtime.canvas);
          canvas.width = 640;
          canvas.height = 480;
          canvas.style.objectFit = 'contain';
          gameManager.screenshot = () => capturePNG(canvas);
        }
        await startDolphinGPU(runtime, error => {
          if (loading) {
            fail(error);
            runtime.retireDolphin();
            return;
          }
          console.error(error);
          stop('WebGPU stopped. Close and try Software.', true);
        }, {display:direct ? canvas : null, diagnostics:window.EJS_dolphinDiagnostics === true});
        window.addEventListener('pagehide', event => {
          if (!event.persisted) runtime.presentation.stop();
        }, {once:true});
      } catch (error) {
        fail(error);
        throw error;
      }
    };
    window.EJS_dolphinWebGPU = {direct, worker, start};
  }
  // The loader dynamically inserts the remaining scripts and stylesheets.
  window.addEventListener('error', event => {
    if (event.target instanceof HTMLScriptElement || event.target instanceof HTMLLinkElement) fail();
  }, true);
  Object.assign(window, {
    EJS_player: '#game', EJS_core: 'dolphin', EJS_pathtodata: '/data/',
    EJS_gameName: header.fileName, EJS_gameUrl: url,
    EJS_startOnLoaded: true, EJS_threads: true, EJS_disableCue: true,
    EJS_DEBUG_XX: true, EJS_disableAutoLang: false,
    EJS_disableDatabases: true, EJS_disableLocalStorage: true,
    EJS_defaultOptions: { webgl2Enabled: 'enabled' },
    EJS_onGameError: fail,
    EJS_onGameStart() {
      if (!loading) return;
      loading = false;
      URL.revokeObjectURL(url);
      window.EJS_emulator.Module.onDolphinStop = () => stop('Dolphin stopped. Close the player to start again.');
      status.textContent = 'Running';
    }
  });
  open.textContent = 'Close';
  // A fresh document tears down the entire pthread pool and the virtual filesystem.
  open.onclick = () => location.reload();
  status.textContent = 'Loading…';
  const script = document.createElement('script');
  script.src = '/data/loader.js';
  document.body.appendChild(script);
};
