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

export function gameManagerBindings(source) {
  const bindings = [...source.matchAll(/\.cwrap\("([\w]+)"/g)].map(match => match[1]);
  if (!bindings.length) throw Error('No GameManager bindings found');
  return [...new Set(bindings)];
}

// Emscripten minifies the WASM names. Resolve each public JS binding against the
// actual exported function, so an unused string in the glue cannot pass the check.
export function inspectBindings(wasm, glue, gameManager) {
  const names = new Set(WebAssembly.Module.exports(wasm).filter(e => e.kind === 'function').map(e => e.name));
  const present = new Set();
  for (const [, publicName, wasmName] of glue.matchAll(/Module\["_([\w]+)"\]=wasmExports\["([\w]+)"\]/g)) {
    if (names.has(wasmName)) present.add(publicName);
  }
  const missing = list => list.filter(name => !present.has(name));
  return {
    dolphinMissing: missing(['BootDisc', 'SetCorePaused', 'StopCore', 'SetPadState', 'SaveStateFile', 'LoadStateFile']),
    libretroMissing: missing(libretroApi),
    emulatorJsMissing: missing(gameManager ?? ['system_restart', 'simulate_input', 'toggleMainLoop', 'load_state', 'cmd_savefiles'])
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const retro = process.argv.includes('--libretro');
  const linked = process.argv.includes('--retroarch');
  let path = 'dist/cores/dolphin/dolphin-core-upstream.';
  if (retro) path = 'libretro-build/runtime/dolphin_libretro.';
  if (linked) path = 'emulatorjs-build/dolphin_libretro.';
  const methods = linked
    ? gameManagerBindings(readFileSync('vendor/emulatorjs/data/src/GameManager.js', 'utf8'))
    : undefined;
  const result = inspectBindings(await WebAssembly.compile(readFileSync(path + 'wasm')),
    readFileSync(path + 'js', 'utf8'), methods);
  if (linked) {
    if (methods.length !== 29) throw Error('Unexpected EmulatorJS 4.2.3 GameManager API');
    console.log('Checked', methods.length, 'GameManager bindings and', libretroApi.length, 'Libretro entry points');
  }
  const {libretroMissing, emulatorJsMissing, dolphinMissing} = result;
  console.log(JSON.stringify(linked ? {libretroMissing, emulatorJsMissing} : result, null, 2));
  const missing = retro || linked ? libretroMissing : dolphinMissing;
  const requireFrontend = linked || process.argv.includes('--require-emulatorjs');
  if (missing.length || (requireFrontend && emulatorJsMissing.length)) process.exitCode = 1;
}
