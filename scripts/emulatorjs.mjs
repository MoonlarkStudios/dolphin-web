import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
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
export function inspectBindings(wasm, glue, gameManager, service = false, regular = false, analysis = false) {
  const names = new Set(WebAssembly.Module.exports(wasm).filter(e => e.kind === 'function').map(e => e.name));
  const present = new Set();
  for (const [, publicName, wasmName] of glue.matchAll(/Module\["_([\w]+)"\]=wasmExports\["([\w]+)"\]/g)) {
    if (names.has(wasmName)) present.add(publicName);
  }
  for (const key of ['DolphinGuestService', 'DolphinGuestServiceStats']) {
    if (present.has(key) !== service) throw Error('Unexpected worker audio service binding ' + key);
  }
  if (present.has('DolphinWeb_AotAnalysisForTest') !== analysis || (analysis && (regular || service)))
    throw Error('Unexpected worker analysis binding DolphinWeb_AotAnalysisForTest');
  if (regular) {
    for (const name of present) {
      if (name.endsWith('ForTest') ||
          /^(?:DolphinGuest|DolphinWeb_(?:AotTest|JitOracle|JitFailNext|JitRegionStats))/.test(name))
        throw Error('Unexpected interpreter probe binding ' + name);
    }
  }
  const missing = list => list.filter(name => !present.has(name));
  return {
    dolphinMissing: missing(['BootDisc', 'SetCorePaused', 'StopCore', 'SetPadState', 'SaveStateFile', 'LoadStateFile']),
    libretroMissing: missing(libretroApi),
    emulatorJsMissing: missing(gameManager ?? ['system_restart', 'simulate_input', 'toggleMainLoop', 'load_state', 'cmd_savefiles'])
  };
}

export async function inspectRetroArch(archive, build = 'emulatorjs-build', service = false,
  regular = build === 'emulatorjs-build', analysis = false) {
  function entry(name) {
    const bytes = execFileSync('7z', ['x', '-so', archive, name], {maxBuffer:64 * 1024 * 1024});
    if (!bytes.equals(readFileSync(build + '/' + name))) {
      throw Error('Archive does not match the current build of ' + name);
    }
    return bytes;
  }
  const methods = gameManagerBindings(readFileSync('vendor/emulatorjs/data/src/GameManager.js', 'utf8'));
  if (methods.length !== 29) throw Error('Unexpected EmulatorJS 4.2.3 GameManager API');
  const hooks = ['DolphinWeb_EnableWebGPU', 'DolphinWeb_SyncField', 'DolphinWeb_ResetPressed',
    'DolphinWeb_Profile', 'DolphinWeb_Loop', 'DolphinWeb_SetFusedMadd', 'DolphinWeb_FusedMadd',
    'DolphinWeb_ClearAudio', 'DolphinWeb_AudioStats', 'DolphinWeb_BindFrontend', 'DolphinWeb_Ready'];
  if (regular) hooks.push('ReadDisc', 'GetDataSize', 'malloc', 'free', 'DolphinWeb_RegionTransfers',
    'DolphinWeb_AotKeyParts', 'DolphinWeb_AotRamReady', 'DolphinWeb_AotLayoutHash',
    'DolphinWeb_AotRegionHeapBases', 'DolphinWeb_AotTranslate', 'DolphinWeb_AotQueueRegion',
    'DolphinWeb_JitHelperName', 'DolphinWeb_JitHelperSignature', 'DolphinWeb_JitStateLayout',
    'DolphinWeb_RegionChainHelper', 'DolphinWeb_JitSetRegionsEnabled');
  const {libretroMissing, emulatorJsMissing} = inspectBindings(
    await WebAssembly.compile(entry('dolphin_libretro.wasm')), entry('dolphin_libretro.js').toString(),
    [...methods, ...hooks], service, regular, analysis);
  if (libretroMissing.length || emulatorJsMissing.length) {
    throw Error('Missing archive bindings: ' + [...libretroMissing, ...emulatorJsMissing].join(', '));
  }
  console.log('Checked', methods.length, 'GameManager bindings,', libretroApi.length, 'Libretro entry points and',
    hooks.length, 'Dolphin hooks in archive');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.includes('--retroarch')) {
    await inspectRetroArch('emulatorjs-build/dolphin-thread-wasm.data');
  } else {
    const retro = process.argv.includes('--libretro');
    const path = retro ? 'libretro-build/runtime/dolphin_libretro.' : 'dist/cores/dolphin/dolphin-core-upstream.';
    const result = inspectBindings(await WebAssembly.compile(readFileSync(path + 'wasm')), readFileSync(path + 'js', 'utf8'));
    console.log(JSON.stringify(result, null, 2));
    const missing = retro ? result.libretroMissing : result.dolphinMissing;
    if (missing.length || (process.argv.includes('--require-emulatorjs') && result.emulatorJsMissing.length)) process.exitCode = 1;
  }
}
