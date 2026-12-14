import { readDiscHeader } from '/disc.js';

const input = document.querySelector('input');
const open = document.querySelector('#open');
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
  let loading = true;
  const fail = () => {
    if (!loading) return;
    loading = false;
    URL.revokeObjectURL(url);
    status.textContent = 'Startup failed. Close the player to try another disc.';
  };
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
      const emulator = window.EJS_emulator;
      emulator.Module.onDolphinStop = () => {
        // The dummy core has no game to save or restart on beforeunload.
        emulator.started = false;
        emulator.Module.pauseMainLoop();
        document.querySelector('#game').inert = true;
        status.textContent = 'Dolphin stopped. Close the player to start again.';
      };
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
