import {createHash} from 'node:crypto';
import {readFileSync, writeFileSync} from 'node:fs';

const bindings = ['ticks', 'init', 'boot', 'id', 'pal', 'wait', 'pad', 'step', 'drain', 'stop',
  'samples', 'count', 'mix', 'save', 'load'];
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

// Never stage a half-linked pair or substitute the instrumented build for
// the standalone player. The build writes the manifest only after linking.
export function browserEngine(probe, publish = false) {
  const directory = 'libretro-build/browser' + (probe ? '-probe/' : '/');
  const read = ext => readFileSync(directory + 'engine.' + ext);
  const js = read('js'), wasm = read('wasm');
  const names = WebAssembly.Module.exports(new WebAssembly.Module(wasm)).map(e => e.name);
  if (names.some(name => name.startsWith('retro_')) ||
      bindings.some(name => !names.includes('browser_' + name)))
    throw Error('Wrong browser engine exports');
  for (const mark of ['dolphin.resume.', 'dolphin.enter.', 'dolphin.field.']) {
    if (js.includes(mark) !== probe) throw Error('Wrong browser instrumentation for ' + mark);
  }
  const manifest = JSON.stringify({js:hash(js), wasm:hash(wasm)});
  if (publish) writeFileSync(directory + 'engine.json', manifest);
  else if (read('json').toString() !== manifest) throw Error('Browser engine changed since link');
  return {js, wasm};
}
