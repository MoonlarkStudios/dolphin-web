// Local comparison only. The disc and checkpoint go through file inputs.
// No file, screenshot, game ID or save data is written to the report.
import { chromium } from 'playwright';
import { statSync } from 'node:fs';
import { serve } from '../scripts/serve.mjs';
import { serveEmulatorJS } from '../scripts/serve-emulatorjs.mjs';
import { measureCanvas } from './measure-canvas.mjs';
import { observeDiscWrite } from './observe-disc.mjs';

const { GAMECUBE_DISC:disc, GAMECUBE_STATE:state } = process.env;
if (!disc || !state) throw Error('Set GAMECUBE_DISC and GAMECUBE_STATE to a matching disc and raw Dolphin save');
const targets = process.argv.length > 2 ? process.argv.slice(2) : ['emulatorjs', 'webgpu'];
if (targets.some(target => !['webgpu', 'software', 'emulatorjs'].includes(target))) {
  throw Error('Expected emulatorjs, webgpu or software');
}
if (statSync(state).size <= 28 || statSync(state).size > 64 * 1024 * 1024 - 28)
  throw Error('Invalid checkpoint size');

async function startStandalone(renderer) {
  const {openGameCube} = await import('/player/index.js');
  const game = await openGameCube(document.querySelector('#view'), document.querySelector('#disc').files[0],
    {renderer, onError: error => { window.sceneError = error.message; }});
  await game.setMuted(false);
  window.scene = {
    gameId:game.gameId,
    canvas:document.querySelector('#view iframe').contentDocument.querySelector('#screen'),
    restore:bytes => game.importState(bytes),
    ticks:() => game.metrics().ticks,
    stick:x => game.setPad(0, {buttons:x ? [x > 0 ? 'STICK_RIGHT' : 'STICK_LEFT'] : []}),
    audioRunning:() => game.metrics().audioRunning,
    close:() => game.close()
  };
}

async function startRetroArch() {
  const e = window.EJS_emulator;
  if (!e?.started || e.getCore() !== 'dolphin') throw Error('EmulatorJS failed to boot');
  const {Module:c, gameManager:m} = e;
  const {identifyDisc} = await import('/disc.js');
  const gameId = await identifyDisc(document.querySelector('footer input[type=file]').files[0]);
  let expectedStick = 0;
  window.scene = {
    gameId, canvas:e.canvas,
    async restore(bytes) {
      // Libretro accepts a bare core state. Prefix the exact StateHeader from
      // libretro/core.cpp. Dolphin still validates the original save payload.
      const data = new Uint8Array(28 + bytes.byteLength);
      data.set(new TextEncoder().encode('aff2fd53-1'));
      data.set(new Uint8Array(bytes, 0, 6), 16);
      new DataView(data.buffer).setUint32(24, bytes.byteLength, true);
      data.set(new Uint8Array(bytes), 28);
      const generation = c._GetLastLoadedCheckpointGeneration();
      m.loadState(data);
      const deadline = performance.now() + 15000;
      while (generation === c._GetLastLoadedCheckpointGeneration()) {
        if (performance.now() >= deadline) throw Error('RetroArch did not apply the checkpoint');
        await new Promise(resolve => setTimeout(resolve, 30));
      }
    },
    ticks:() => (c._GetCoreTicksHigh() >>> 0) * 2**32 + (c._GetCoreTicksLow() >>> 0),
    stick(x) {
      if (expectedStick) {
        const stats = c.UTF8ToString(c._GetVideoStats());
        const actual = Number(stats.match(/ stick:(\d+),/)?.[1]);
        if (actual !== 128 + expectedStick * 101) throw Error('Dolphin did not observe the requested stick movement');
      }
      m.simulateInput(0, 16, x > 0 ? 32767 : 0);
      m.simulateInput(0, 17, x < 0 ? 32767 : 0);
      expectedStick = x;
    },
    audioRunning:() => !e.muted && c.AL.currentCtx?.audioCtx?.state === 'running',
    close:() => c.pauseMainLoop()
  };
}

async function trial(target, url, browser) {
  const linked = target === 'emulatorjs';
  const ctx = await browser.newContext({serviceWorkers:'block', viewport:{width:1024, height:800}});
  const errors = [];
  let optionalCacheAbsent = false;
  await ctx.route('**/*', route => {
    const request = route.request();
    if (request.url().startsWith(url) && ['GET','HEAD'].includes(request.method())) return route.continue();
    errors.push('Unexpected external request');
    return route.abort();
  });
  const page = await ctx.newPage();
  page.on('pageerror', error => errors.push(error.message));
  page.on('response', response => {
    // The standalone worker probes for a prewarmed JIT cache. The pinned
    // source ships without it and explicitly treats this one 404 as a miss.
    if (!linked && response.status() === 404 && response.url() === url + 'player/cores/dolphin/prebuilt-jit-cache.bin') {
      optionalCacheAbsent = true;
      return;
    }
    if (response.status() >= 400) errors.push('HTTP ' + response.status() + ' ' + new URL(response.url()).pathname);
  });
  page.on('console', msg => {
    if (/Dolphin Libretro:|block not installed|Aborted\(|Failed to start game/.test(msg.text())) errors.push(msg.text());
  });
  if (linked) await page.addInitScript(observeDiscWrite);
  await page.goto(url);
  await page.evaluate(() => {
    document.querySelector('#view').style.cssText = 'width:640px;height:480px';
    for (const name of ['disc', 'state']) {
      const input = document.createElement('input');
      input.type = 'file';
      input.hidden = true;
      input.id = name;
      document.body.appendChild(input);
    }
  });
  const cdp = await ctx.newCDPSession(page);
  const launch = performance.now();
  if (linked) {
    await page.locator('footer input[type=file]').setInputFiles(disc);
    await page.waitForFunction(() => /^(Running|Startup failed)/.test(document.querySelector('output').textContent));
    await page.evaluate(startRetroArch);
  } else {
    await page.locator('#disc').setInputFiles(disc);
    await page.evaluate(startStandalone, target);
  }
  const bootMs = Math.round(performance.now() - launch);
  if (errors.length) throw Error(errors[0]);
  const {backingStorageSize} = await cdp.send('Runtime.getHeapUsage');
  const write = await page.evaluate(() => window.discWrite);
  if (linked && write?.bytes !== statSync(disc).size) throw Error('Disc write not observed');
  await page.waitForTimeout(3000);
  await page.locator('#state').setInputFiles(state);
  await page.evaluate(async () => {
    const bytes = await document.querySelector('#state').files[0].arrayBuffer();
    if (new TextDecoder().decode(new Uint8Array(bytes, 0, 6)) !== window.scene.gameId)
      throw Error('Checkpoint is for another game');
    await window.scene.restore(bytes);
  });
  await page.waitForTimeout(5000);
  const metrics = await page.evaluate(measureCanvas, {seconds:12, clockHz:486000000});
  const failure = await page.evaluate(async () => {
    await window.scene.close();
    return window.sceneError;
  });
  if (failure || errors.length) throw Error(failure || errors[0]);
  return {
    target, browser:browser.version(), bootMs,
    ...(!linked && {optionalCacheAbsent}),
    ...(linked && {discShared:write.shared, discWriteMs:Math.round(write.ms*100)/100,
      startupBackingMiB:Math.round(backingStorageSize/1048576)}),
    ...metrics
  };
}

async function run(target) {
  const args = ['--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'];
  if (process.env.DOLPHIN_LINUX_GPU === '1') {
    args.push('--enable-gpu', '--enable-unsafe-webgpu', '--ignore-gpu-blocklist',
      '--disable-features=Vulkan', '--use-angle=vulkan', '--disable-vulkan-surface');
  }
  const server = await (target === 'emulatorjs' ? serveEmulatorJS() : serve());
  let browser, timer;
  try {
    browser = await chromium.launch({channel:'chromium', chromiumSandbox:true, args});
    const {gpu} = await (await browser.newBrowserCDPSession()).send('SystemInfo.getInfo');
    if (gpu.featureStatus.gpu_compositing !== 'enabled' ||
        (target === 'webgpu' && gpu.featureStatus.webgpu !== 'enabled'))
      throw Error('Hardware acceleration unavailable for ' + target);
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error(target + ' benchmark timed out')), 100000);
    });
    console.log(JSON.stringify(await Promise.race([trial(target, server.url, browser), deadline])));
  } finally {
    clearTimeout(timer);
    await browser?.close();
    server.close();
  }
}

for (const target of targets) await run(target);
