import { readFileSync, writeFileSync } from 'node:fs';

// Keep the pinned checkout intact. Fail loudly on drift in any integration point.
function stage(path, changes) {
  let source = readFileSync('vendor/emulatorjs/data/' + path, 'utf8');
  for (const [from, to] of changes) {
    if (source.split(from).length !== 2) throw Error('Unexpected EmulatorJS source in ' + path);
    source = source.replace(from, to);
  }
  writeFileSync('emulatorjs-build/' + path.split('/').pop(), source);
}

// The legacy 7z worker generates a function with eval in cwrap. Its one call
// can use the same Emscripten API directly under the demo's restricted CSP.
stage('compression/extract7z.js', [
  ['Module.cwrap("extract","number",["string"])', 'path=>Module.ccall("extract","number",["string"],[path])']
]);
// Disable only the CDN update ping in this local-only demo.
stage('src/emulator.js', [
  ['if (this.debug || (window.location && ["localhost", "127.0.0.1"].includes(location.hostname))) this.checkForUpdates();', '']
]);
