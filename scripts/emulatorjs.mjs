import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

// Emscripten minifies the WASM names. Resolve each public JS binding against the
// actual exported function, so an unused string in the glue cannot pass the check.
export function inspectBindings(wasm, glue) {
  const names = new Set(WebAssembly.Module.exports(wasm).filter(e => e.kind === 'function').map(e => e.name));
  const present = new Set(names);
  for (const [, publicName, wasmName] of glue.matchAll(/Module\["_([\w]+)"\]=wasmExports\["([\w]+)"\]/g)) {
    if (names.has(wasmName)) present.add(publicName);
  }
  const missing = list => list.filter(name => !present.has(name));
  return {
    dolphinMissing: missing(['BootDisc', 'SetCorePaused', 'StopCore', 'SetPadState', 'SaveStateFile', 'LoadStateFile']),
    libretroMissing: missing(['retro_init', 'retro_load_game', 'retro_run', 'retro_set_video_refresh', 'retro_set_audio_sample_batch']),
    emulatorJsMissing: missing(['system_restart', 'simulate_input', 'toggleMainLoop', 'load_state', 'cmd_savefiles'])
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const path = 'dist/cores/dolphin/dolphin-core-upstream.';
  const result = inspectBindings(await WebAssembly.compile(readFileSync(path + 'wasm')), readFileSync(path + 'js', 'utf8'));
  console.log(JSON.stringify(result, null, 2));
  if (result.dolphinMissing.length || (process.argv.includes('--require-emulatorjs') && result.emulatorJsMissing.length)) {
    process.exitCode = 1;
  }
}
