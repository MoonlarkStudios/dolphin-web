import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { serveEmulatorJS } from '../scripts/serve-emulatorjs.mjs';

const disc = process.env.GAMECUBE_DISC;
if (!disc) throw Error('Set GAMECUBE_DISC to a local GameCube disc');
const server = await serveEmulatorJS();
let browser;
try {
  browser = await chromium.launch({ channel:'chromium', chromiumSandbox:true, args:[
    '--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    '--enable-unsafe-swiftshader'
  ]});
  const ctx = await browser.newContext({serviceWorkers:'block', viewport:{width:1024, height:800}});
  const blocked = [], errors = [], archives = [];
  await ctx.route('**/*', route => {
    const r = route.request();
    if (r.url().startsWith(server.url) && ['GET','HEAD'].includes(r.method())) return route.continue();
    blocked.push(r.method());
    return route.abort();
  });
  const page = await ctx.newPage();
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', msg => {
    if (/Dolphin Libretro:|block not installed|Aborted\(|Failed to start game/.test(msg.text()))
      errors.push(msg.text().slice(0,160));
    if (process.env.VERBOSE && !msg.text().startsWith('[s27-')) console.log(msg.text().slice(0,230));
  });
  page.on('response', r => {
    if (r.url().endsWith('.data')) archives.push([new URL(r.url()).pathname, r.status()]);
    if (r.status() >= 400) errors.push('HTTP ' + r.status());
  });
  // Observe the actual Web Audio buffers scheduled by RetroArch's OpenAL
  // driver. The test never replaces audio, video or controller callbacks.
  await page.addInitScript(() => {
    const start = AudioBufferSourceNode.prototype.start;
    window.outputStats = {buffers:0, nonSilent:0};
    AudioBufferSourceNode.prototype.start = function(...args) {
      const audio = this.buffer;
      if (audio) {
        ++outputStats.buffers;
        if (audio.getChannelData(0).some(x => Math.abs(x) > 0.00001)) ++outputStats.nonSilent;
      }
      return start.apply(this, args);
    };
  });
  await page.goto(server.url);
  await page.locator('input').setInputFiles({name:'bad.iso', mimeType:'application/octet-stream', buffer:Buffer.alloc(128)});
  await page.getByText('Expected a GameCube disc.', {exact:true}).waitFor();
  assert.deepEqual(archives, []);
  await page.locator('input').setInputFiles(disc);
  await page.waitForFunction(() => document.querySelector('output').textContent === 'Running' ||
    window.EJS_emulator?.failedToStart, null, {timeout:60000});
  assert.deepEqual(archives, [['/data/cores/dolphin-thread-wasm.data', 200]]);
  const results = await page.evaluate(async () => {
    const e = window.EJS_emulator;
    const { gameManager:m, Module:c } = e;
    const check = (value, error) => { if (!value) throw Error(error); };
    check(e.started && e.getCore() === 'dolphin' && m instanceof window.EJS_GameManager, 'EmulatorJS startup failed');
    const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
    const until = async (condition, label) => {
      const deadline = performance.now() + 45000;
      while (!condition()) {
        check(performance.now() < deadline, 'Timed out waiting for ' + label);
        await wait(40);
      }
    };
    const ticks = () => (c._GetCoreTicksHigh()>>>0)*2**32 + (c._GetCoreTicksLow()>>>0);
    const frame = () => m.getFrameNum();
    const images = new Set();
    const canvas = document.createElement('canvas');
    canvas.width = 80;
    canvas.height = 60;
    const context = canvas.getContext('2d', {willReadFrequently:true});
    for (const target of [120, 300, 480, 660, 840, 1020]) {
      await until(() => frame() >= target, 'frame ' + target);
      const png = await Promise.race([m.screenshot(), wait(5000).then(() => null)]);
      check(png && png.length > 64, 'No RetroArch screenshot');
      const bitmap = await createImageBitmap(new Blob([png], {type:'image/png'}));
      context.drawImage(bitmap, 0, 0, 80, 60);
      bitmap.close();
      const data = context.getImageData(0, 0, 80, 60).data;
      let min = 255, max = 0, hash = 0;
      for (let i = 0; i < data.length; i += 4) {
        min = Math.min(min, data[i]);
        max = Math.max(max, data[i]);
        hash = Math.imul(hash ^ data[i], 16777619);
      }
      if (max - min > 10) images.add(hash);
      console.log('Progress',frame(),c._GetFrame(),c._GetPpcWasmBlockRunCount(),images.size);
    }
    const press = async id => {
      const at = frame();
      m.simulateInput(0, id, 1);
      await until(() => frame() >= at + 6, 'input');
      m.simulateInput(0, id, 0);
    };
    await press(3);
    await until(() => frame() > 1400, 'title screen');
    await press(3);
    await until(() => frame() > 1620, 'game menu');
    await press(8);
    await wait(2000);
    const measured = {frames:frame(), xfb:c._GetFrame(), jitBlocks:c._GetPpcWasmBlockRunCount()>>>0,
      images:images.size, ...window.outputStats};
    m.toggleMainLoop(0);
    await wait(150);
    const before = ticks();
    await wait(250);
    check(ticks() === before && m.supportsStates(), 'Pause or state support failed');
    const state = m.getState();
    check(state.byteLength >= 64*1024*1024, 'Missing save payload');
    m.toggleMainLoop(1);
    await until(() => ticks() > before + 350000000, 'resume');
    const later = ticks();
    const generation = c._GetLastLoadedCheckpointGeneration();
    m.loadState(state);
    await until(() => c._GetLastLoadedCheckpointGeneration() !== generation, 'restore');
    const restored = (c._GetLastLoadedCoreTicksHigh()>>>0)*2**32 + (c._GetLastLoadedCoreTicksLow()>>>0);
    check(restored === before && ticks() < later, 'State did not rewind the guest');
    const at = frame();
    m.restart();
    await until(() => frame() >= at + 10, 'post-reset frames');
    return {...measured, stateBytes:state.byteLength};
  });
  console.log(results);
  assert.ok(results.xfb > 0 && results.images >= 2 && results.nonSilent > 0 && results.jitBlocks > 0);
  await page.locator('#open').click();
  await page.getByText('Open disc', {exact:true}).waitFor();
  assert.deepEqual(blocked, []);
  assert.deepEqual(errors, []);
} finally {
  await browser?.close();
  server.close();
}
