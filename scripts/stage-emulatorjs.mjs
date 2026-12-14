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
// Let RetroArch's ResizeObserver measure the canvas during JSPI startup,
// then wait before exposing controls or announcing a successful start.
stage('src/emulator.js', [
  // This path receives the complete, uncompressed XHR response. The local
  // player discards it after the write, so MEMFS can retain the same bytes.
  // Keep the normal copy for cached downloads and extracted archive entries.
  ['this.gameManager.FS.writeFile(altName, fileData);', `this.gameManager.FS.writeFile(altName, fileData, {
                            canOwn: this.getCore() === "dolphin" && this.config.disableDatabases &&
                                this.config.gameUrl.startsWith("blob:") && fileData.byteLength === fileData.buffer.byteLength
                        });`],
  ['    startGame() {', '    async startGame() {'],
  ['this.game.appendChild(this.canvas);', 'this.canvas.style.visibility = "";'],
  ['this.Module.callMain(args);', `this.canvas.style.visibility = "hidden";
            this.game.appendChild(this.canvas);
            await this.Module.callMain(args);`],
  ['    startGameError(message) {', '    startGameError(message) {\n        window.EJS_onGameError?.(message);'],
  ['if (this.debug || (window.location && ["localhost", "127.0.0.1"].includes(location.hostname))) this.checkForUpdates();', '']
]);
