import { identifyDisc } from '/disc.js';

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
  try {
    await identifyDisc(file);
  } catch (error) {
    status.textContent = error.message;
    input.value = '';
    return;
  }

  const ext = file.name.split('.').pop().toLowerCase();
  const url = URL.createObjectURL(file);
  const fail = () => {
    URL.revokeObjectURL(url);
    status.textContent = 'Startup failed. Close the player to try another disc.';
  };
  Object.assign(window, {
    EJS_player: '#game', EJS_core: 'dolphin', EJS_pathtodata: '/data/',
    EJS_gameName: 'disc.' + ext, EJS_gameUrl: url,
    EJS_startOnLoaded: true, EJS_threads: true, EJS_disableCue: true,
    EJS_DEBUG_XX: true, EJS_disableAutoLang: false,
    EJS_disableDatabases: true, EJS_disableLocalStorage: true,
    EJS_defaultOptions: { webgl2Enabled: 'enabled' },
    async EJS_onGameStart() {
      URL.revokeObjectURL(url);
      try {
        const emulator = window.EJS_emulator;
        await emulator.Module.dolphinReady;
        if (!emulator.Module._retro_serialize_size()) return fail();
        emulator.setVolume(emulator.muted ? 0 : emulator.volume);
        status.textContent = 'Running';
      } catch {
        fail();
      }
    }
  });
  open.textContent = 'Close';
  // A fresh document tears down the entire pthread pool and the virtual filesystem.
  open.onclick = () => location.reload();
  status.textContent = 'Loading…';
  const script = document.createElement('script');
  script.src = '/data/loader.js';
  script.onerror = fail;
  document.body.appendChild(script);
};
