import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const libretroApi = [
  'api_version', 'init', 'deinit', 'get_system_info', 'get_system_av_info',
  'set_environment', 'set_video_refresh', 'set_audio_sample', 'set_audio_sample_batch',
  'set_input_poll', 'set_input_state', 'set_controller_port_device', 'reset', 'run',
  'serialize_size', 'serialize', 'unserialize', 'cheat_reset', 'cheat_set',
  'load_game', 'load_game_special', 'unload_game', 'get_region',
  'get_memory_data', 'get_memory_size'
].map(name => 'retro_' + name);

// Emscripten minifies the WASM names. Resolve each public JS binding against the
// actual exported function, so an unused string in the glue cannot pass the check.
export function inspectBindings(wasm, glue) {
  const names = new Set(WebAssembly.Module.exports(wasm).filter(e => e.kind === 'function').map(e => e.name));
  const present = new Set();
  for (const [, publicName, wasmName] of glue.matchAll(/Module\["_([\w]+)"\]=wasmExports\["([\w]+)"\]/g)) {
    if (names.has(wasmName)) present.add(publicName);
  }
  const missing = list => list.filter(name => !present.has(name));
  return {
    dolphinMissing: missing(['BootDisc', 'SetCorePaused', 'StopCore', 'SetPadState', 'SaveStateFile', 'LoadStateFile']),
    libretroMissing: missing(libretroApi),
    emulatorJsMissing: missing(['system_restart', 'simulate_input', 'toggleMainLoop', 'load_state', 'cmd_savefiles'])
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const retro = process.argv.includes('--libretro');
  const path = retro ? 'libretro-build/runtime/dolphin_libretro.' : 'dist/cores/dolphin/dolphin-core-upstream.';
  const result = inspectBindings(await WebAssembly.compile(readFileSync(path + 'wasm')), readFileSync(path + 'js', 'utf8'));
  console.log(JSON.stringify(result, null, 2));
  const missing = retro ? result.libretroMissing : result.dolphinMissing;
  if (missing.length || (process.argv.includes('--require-emulatorjs') && result.emulatorJsMissing.length)) {
    process.exitCode = 1;
  }
}
