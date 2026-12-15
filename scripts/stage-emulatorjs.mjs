import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { read, modules } from './host-sources.mjs';

// Keep the pinned checkout intact. Fail loudly on drift in any integration point.
function adapt(path, source, changes) {
  for (const [from, to] of changes) {
    if (source.split(from).length !== 2) throw Error('Unexpected source in ' + path);
    source = source.replace(from, to);
  }
  return source;
}

function stage(path, changes) {
  const source = readFileSync('vendor/emulatorjs/data/' + path, 'utf8');
  writeFileSync('emulatorjs-build/' + path.split('/').pop(), adapt(path, source, changes));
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
  // The Emscripten WebGL context must never claim the canvas that is
  // transferred to the direct presenter. Keep all EJS handlers on that canvas.
  ['canvas: this.canvas,', `canvas: this.getCore() === "dolphin" && window.EJS_dolphinWebGPU?.direct
                ? document.createElement("canvas") : this.canvas,`],
  ['this.game.appendChild(this.canvas);', 'this.canvas.style.visibility = "";'],
  ['this.Module.callMain(args);', `this.canvas.style.visibility = "hidden";
            this.game.appendChild(this.canvas);
            if (this.getCore() === "dolphin") await window.EJS_dolphinWebGPU?.start(this);
            await this.Module.callMain(args);
            if (this.Module.dolphinGPU?.active === false) throw Error("Dolphin WebGPU stopped during boot");`],
  ['    startGameError(message) {', '    startGameError(message) {\n        window.EJS_onGameError?.(message);'],
  // The upstream RetroArch screenshot branch has no 1x callback. The
  // direct canvas PNG already has native resolution at both 1x and 0.
  [`if (imageUpscale === 0) {
                    callback(blob, "png");`, `if (imageUpscale === 0 || (imageUpscale === 1 && this.Module.dolphinGPU?.direct)) {
                    callback(blob, "png");`],
  ['if (this.debug || (window.location && ["localhost", "127.0.0.1"].includes(location.hostname))) this.checkForUpdates();', '']
]);

// Reuse the pinned renderer and its dependencies without booting the
// standalone disc worker or a second copy of Dolphin.
const out = 'emulatorjs-build/dolphin-webgpu/';
const worker = 'src/upstream-discio-worker.js';
for (const path of modules) {
  if (path === worker) continue;
  const dst = out + path.slice('src/'.length);
  mkdirSync(dirname(dst), {recursive:true});
  writeFileSync(dst, read(path));
}
const replay = adapt(worker, read(worker).toString(), [
  ['self.addEventListener("message", (event) => workerBusy.run(handleWorkerMessage, event));', ''],
  [`queueWgpuVsyncFrame(api?.getFrame?.() ?? 0, wgpuExactCapture.currentBoot(), !hardwareInputMarkerApplied,
              presentFrameTag, presentFrameTagEpoch);`, 'presentLibretro(presentFrameTag, presentFrameTagEpoch);'],
  ['wgpuNewFrames.shown(f.tag, f.tagEpoch);', `const kind = wgpuNewFrames.shown(f.tag, f.tagEpoch);
  self.postMessage({type:'presented', ...frameStats(), kind, at:performance.timeOrigin + performance.now(),
    dropped:wgpuVsync.stats.dropped, ...wgpuPresentVsyncStats});`]
]);
writeFileSync(out + 'replay.js', replay + '\n' + readFileSync('emulatorjs/gpu-worker.js', 'utf8'));
writeFileSync(out + 'host.js', readFileSync('emulatorjs/gpu.js'));
