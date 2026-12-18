import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright';
import { serveEmulatorJS } from '../scripts/serve-emulatorjs.mjs';
import { checkWorkerBoot, requestWorkerBoot, workerBootOptions } from './worker-boot.mjs';
import { openingSampler } from './boot-images.mjs';
import { observeDiscWrite } from './observe-disc.mjs';
import { chromiumOptions, requireHardware } from './chromium.mjs';

const {values} = parseArgs({options:{
  'early-start':{type:'boolean', default:false},
  'single-core':{type:'boolean', default:false},
  'gpu-idle':{type:'string'}
}});
const boot = workerBootOptions({cpuThread:values['single-core'] ? false : undefined, gpuIdle:values['gpu-idle']});
const trial = Object.keys(boot).length > 0;
const disc = process.env.GAMECUBE_DISC;
if (!disc) throw Error('Set GAMECUBE_DISC to a local GameCube disc');
const renderer = process.env.RENDERER || 'software';
if (!['software', 'webgpu', 'webgpu-worker', 'webgpu-readback'].includes(renderer))
  throw Error('Expected RENDERER=software, webgpu, webgpu-worker or webgpu-readback');
if (trial && renderer !== 'webgpu-worker') throw Error('Boot trials require RENDERER=webgpu-worker');
const webgpu = renderer !== 'software';
const direct = renderer === 'webgpu' || renderer === 'webgpu-worker';
const server = await serveEmulatorJS();
let browser;
async function runBrowser() {
  browser = await chromium.launch(chromiumOptions({softwareGL:!webgpu}));
  if (webgpu) await requireHardware(browser, true);
  const ctx = await browser.newContext({serviceWorkers:'block', viewport:{width:1024, height:800}});
  const blocked = [], errors = [], archives = [];
  await ctx.route('**/*', route => {
    const r = route.request();
    if (r.url().startsWith(server.url) && ['GET','HEAD'].includes(r.method())) return route.continue();
    blocked.push(r.method());
    return route.abort();
  });
  // Pass our initial format check but fail Dolphin's content validation.
  const bad = await ctx.newPage();
  if (process.env.VERBOSE) {
    bad.on('console', msg => console.log('Rejected disc', msg.text().slice(0, 180)));
    bad.on('pageerror', error => console.log('Rejected disc', error.message));
  }
  bad.on('pageerror', error => errors.push(error.message));
  await bad.goto(server.url);
  await bad.selectOption('#renderer', renderer);
  const truncated = Buffer.alloc(128);
  truncated.write('TEST01');
  truncated.writeUInt32BE(0xc2339f3d, 28);
  const invalidDisc = {name:'truncated.iso', mimeType:'application/octet-stream', buffer:truncated};
  if (webgpu) {
    // Force the real replay worker down the no-adapter path before callMain.
    // A silent fallback would reach the disc check and report a different failure.
    const unavailable = await ctx.newPage();
    unavailable.on('pageerror', error => errors.push(error.message));
    await unavailable.route(server.url + 'data/cores/dolphin-webgpu/replay.js', route => route.fulfill({
      contentType:'application/javascript',
      body:'Object.defineProperty(self.navigator,"gpu",{value:undefined});\n' +
        readFileSync('emulatorjs-build/dolphin-webgpu/replay.js', 'utf8')
    }));
    await unavailable.goto(server.url);
    await unavailable.selectOption('#renderer', renderer);
    await unavailable.locator('input').setInputFiles(invalidDisc);
    await unavailable.locator('output').filter({hasText:'WebGPU unavailable'}).waitFor();
    await unavailable.waitForFunction(() => window.EJS_emulator.failedToStart);
    assert.ok(await unavailable.evaluate(() => {
      const e = window.EJS_emulator;
      return !e.started && !e.Module.dolphinReady && e.Module.presentation.stats.active === false;
    }));
    await unavailable.close();
  }
  await bad.locator('input').setInputFiles(invalidDisc);
  await bad.locator('output').filter({hasText:'Startup failed'}).waitFor({timeout:60000});
  assert.ok(await bad.evaluate(() => {
    const e = window.EJS_emulator;
    return e.failedToStart && !e.started && !!e.Module.dolphinReady && !e.Module.presentation?.stats.active &&
      e.gameManager.getFrameNum() === 0;
  }));
  await bad.close();
  const page = await ctx.newPage();
  await page.addInitScript(() => { window.EJS_dolphinDiagnostics = true; });
  await page.addInitScript(observeDiscWrite);
  await page.addInitScript({content:'window.openingSampler = ' + openingSampler.toString()});
  if (direct) await page.addInitScript(() => {
    window.Worker = class extends Worker {
      constructor(url, options) {
        super(url, options);
        if (String(url).endsWith('/dolphin-webgpu/replay.js')) {
          window.replay = this;
          window.swapMessages = 0;
          this.addEventListener('message', ({data}) => {
            if (data.type === 'presented') ++window.swapMessages;
          });
        }
      }
    };
    // Verify the actual RetroArch WebGL driver as well as worker messages.
    window.videoUploads = 0;
    const gl = WebGL2RenderingContext.prototype;
    const upload = gl.texSubImage2D;
    gl.texSubImage2D = function(...args) {
      if (this.canvas === window.EJS_emulator?.Module?.canvas) ++window.videoUploads;
      return upload.apply(this, args);
    };
  });
  page.on('pageerror', e => {
    if (process.env.VERBOSE) console.log('Page error', e.stack);
    errors.push(e.message);
  });
  let fifoWarning = false;
  page.on('console', msg => {
    if (msg.text().includes('GFX FIFO: Unknown Opcode')) fifoWarning = true;
    if (/Dolphin Libretro:|block not installed|Aborted\(|Failed to start game/.test(msg.text()))
      errors.push(msg.text().slice(0,160));
    if (process.env.VERBOSE && !msg.text().startsWith('[s27-')) console.log(msg.text().slice(0,230));
  });
  page.on('response', r => {
    if (r.url().endsWith('.data')) archives.push([new URL(r.url()).pathname, r.status()]);
    if (r.status() >= 400) errors.push('HTTP ' + r.status());
  });
  // Observe the actual Web Audio buffers scheduled by RetroArch's OpenAL driver.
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
  const openDisc = async () => {
    assert.equal(await page.locator('#renderer').inputValue(), 'software');
    await page.selectOption('#renderer', renderer);
    if (trial) await page.evaluate(requestWorkerBoot, boot);
    await page.locator('input').setInputFiles(disc);
    await page.waitForFunction(() => /^(Running|Startup failed)/.test(document.querySelector('output').textContent),
      null, {timeout:60000});
    assert.equal(await page.locator('output').textContent(), 'Running');
    if (trial) await page.evaluate(checkWorkerBoot, true);
    assert.equal(await page.evaluate(() => !!window.EJS_emulator.Module.presentation?.stats.active), webgpu);
    assert.equal(await page.evaluate(() => {
      const e = window.EJS_emulator;
      return e.Module.canvas !== e.canvas && getComputedStyle(e.Module.canvas).visibility === 'hidden' &&
        e.canvas.isConnected && getComputedStyle(e.canvas).visibility === 'visible' &&
        e.canvas.width === 640 && e.canvas.height === 480 && e.Module.presentation?.stats.direct;
    }), direct);
    const write = await page.evaluate(() => window.discWrite);
    assert.ok(write?.shared, 'MEMFS did not reuse the local disc buffer');
    assert.equal(write.bytes, statSync(disc).size);
    assert.deepEqual(archives.splice(0), [['/data/cores/dolphin-thread-wasm.data', 200]]);
  };
  const closeDisc = async () => {
    await page.locator('#open').click();
    await page.getByText('Open disc', {exact:true}).waitFor();
  };
  await openDisc();
  await page.exposeFunction('startKey', down => down ? page.keyboard.down('Enter') : page.keyboard.up('Enter'));
  const results = await page.evaluate(async earlyStart => {
    const e = window.EJS_emulator;
    const { gameManager:m, Module:c } = e;
    const check = (value, error) => { if (!value) throw Error(error); };
    check(e.started && e.getCore() === 'dolphin' && m instanceof window.EJS_GameManager, 'EmulatorJS startup failed');
    check(/^gc-[0-9a-f]{16}\.(iso|gcm|rvz)$/.test(e.getBaseFileName()), 'Missing disc-specific state name');
    const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
    const until = async (condition, label) => {
      const deadline = performance.now() + 45000;
      while (!await condition()) {
        check(performance.now() < deadline, 'Timed out waiting for ' + label);
        await wait(40);
      }
    };
    const sync = () => check(c._DolphinWeb_SyncField(), 'Guest failed to finish field');
    const ticks = () => {
      sync();
      return (c._GetCoreTicksHigh()>>>0)*2**32 + (c._GetCoreTicksLow()>>>0);
    };
    const gpu = c.presentation?.stats;
    if (gpu) {
      const {probeRelaxedMadd} = await import('/data/cores/dolphin-webgpu/relaxed-madd-probe.js');
      check(c._DolphinWeb_FusedMadd() === Number(probeRelaxedMadd() === 'fused'), 'Unexpected FMA mode');
    }
    const workerLoop = document.querySelector('#renderer').value === 'webgpu-worker';
    if (workerLoop || !gpu?.direct)
      check(!c._DolphinWeb_Loop(1), 'Unexpected or duplicate worker start');
    const pictures = () => gpu ? gpu.frames : c._GetFrame();
    const frame = () => m.getFrameNum();
    const fieldRate = c._retro_get_region() === 1 ? 50 : 60000 / 1001;
    check(!c._DolphinWeb_Profile(0), 'Stopped an inactive profile');
    if (gpu?.direct) {
      check(c._DolphinWeb_Profile(1), 'Cannot start profiling');
      check(!c._DolphinWeb_Profile(1), 'Overwrote an active profile');
    } else {
      check(!c._DolphinWeb_Profile(1), 'Profiling requires direct mode');
    }
    // Read Dolphin's port-zero SI poll, downstream of both input adapters.
    const polled = (bit, down) => {
      sync();
      const stats = c.UTF8ToString(c._GetVideoStats());
      const match = stats.match(/ buttons:([0-9a-f]+)/);
      return match && Boolean(parseInt(match[1], 16) & bit) === down;
    };
    const press = async (bit, send) => {
      check(polled(bit, false), 'Button was already pressed');
      await send(1);
      await until(() => polled(bit, true), 'GameCube button press ' + bit);
      await send(0);
      await until(() => polled(bit, false), 'GameCube button release ' + bit);
    };
    // Some openings wait for input. Keep all six samples and move only
    // the keyboard press so both paths verify the same controller events.
    const capture = window.openingSampler();
    const visible = gpu?.direct && window.openingSampler();
    let uploads, firstField, images = 0, visibleImages;
    for (const target of [120, 300, 480, 660, 840, 1020]) {
      await until(() => frame() >= target, 'frame ' + target);
      if (gpu?.direct) {
        uploads ??= window.videoUploads;
        check(uploads === window.videoUploads, 'Unexpected WebGL texture upload in direct mode');
        // Drain the bounded queue at both samples. The guest must advance
        // one VI per frontend iteration even when fields finish in pairs.
        firstField ??= {ticks:ticks(), frame:frame()};
        const fields = (ticks() - firstField.ticks) * fieldRate / 486000000;
        check(Math.abs(fields - (frame() - firstField.frame)) < 3, 'Guest and frontend field counts diverged');
      }
      if (visible) visibleImages = visible(e.canvas);
      const png = await Promise.race([m.screenshot(), wait(5000).then(() => null)]);
      check(png && png.length > 64, 'No GameManager screenshot');
      const bitmap = await createImageBitmap(new Blob([png], {type:'image/png'}));
      try {
        if (gpu?.direct) check(bitmap.width === 640 && bitmap.height === 480, 'Captured the wrong surface');
        images = capture(bitmap);
      } finally {
        bitmap.close();
      }
      sync();
      console.log('Progress',frame(),pictures(),c._GetPpcWasmBlockRunCount(),images);
      if (earlyStart && target === 480) await press(0x1000, window.startKey);
    }
    if (gpu?.direct) {
      const p = JSON.parse(c.UTF8ToString(c._DolphinWeb_Profile(0)));
      check(p.workerCalls === (workerLoop ? p.calls : 0),
        'RetroArch ran on the wrong thread');
      const measured = p.queue + p.pads + p.sync + p.video + p.audio + p.resume;
      check(p.calls > 0 && p.full <= p.calls && p.continued <= p.calls && p.overBudget <= p.calls,
        'Invalid field counts');
      check(measured > 0 && measured <= p.total + 0.01 && p.longest <= p.total, 'Invalid field timing');
      check(!c._DolphinWeb_Profile(0), 'Reused a stale profile');
    }
    if (!earlyStart) await press(0x1000, window.startKey);
    await until(() => frame() > 1400, 'title screen');
    await press(0x1000, down => m.simulateInput(0, 3, down));
    await until(() => frame() > 1620, 'game menu');
    await press(0x0100, down => m.simulateInput(0, 8, down));
    if (workerLoop) {
      const stick = async (keys, x, y) => {
        for (const id of [16, 17, 18, 19]) m.simulateInput(0, id, keys.includes(id) ? 32767 : 0);
        await until(() => {
          sync();
          return c.UTF8ToString(c._GetVideoStats()).includes(' stick:' + x + ',' + y + ' ');
        }, 'SI stick ' + x + ',' + y);
      };
      await stick([16], 229, 128);
      await stick([16, 19], 199, 199);
      await stick([17, 18], 57, 57);
      await stick([], 128, 128);
    }
    await wait(2000);
    sync();
    if (gpu) check(gpu.active && gpu.draws > 0 && gpu.presents >= gpu.frames, 'WebGPU did not draw');
    // The regular player owns its session history. The desktop tracker
    // can block shutdown while saving this file through the browser thread.
    check(!c.FS.readdir('/dolphin-user/Config').includes('TimePlayed.ini'),
      'Dolphin wrote desktop play history in the browser');
    const measured = {frames:frame(), pictures:pictures(), draws:gpu?.draws, readbacks:gpu?.readbacks,
      jitBlocks:c._GetPpcWasmBlockRunCount()>>>0,
      images, visibleImages, earlyStart, ...window.outputStats};
    // Keep a sentinel for another ID of the same file type. Exercise the real
    // toolbar and read back IndexedDB rather than trusting the success toast.
    const stateKey = e.getBaseFileName() + '.state';
    const otherKey = stateKey.replace(/^gc-./, prefix => prefix === 'gc-0' ? 'gc-1' : 'gc-0');
    await e.storage.states.put(otherKey, new Uint8Array([42]));
    e.changeSettingOption('save-state-location', 'browser');
    e.elements.bottomBar.saveState[0].click();
    await until(async () => (await e.storage.states.get(stateKey))?.byteLength >= 64 * 1024 * 1024,
      'toolbar save in IndexedDB');
    check((await e.storage.states.get(otherKey))?.[0] === 42, 'Saving overwrote another game');
    e.changeSettingOption('save-state-location', 'download');
    const audio = c.AL.currentCtx.audioCtx;
    const driver = () => JSON.parse(c.UTF8ToString(c._DolphinWeb_AudioStats()));
    if (workerLoop) {
      const was = driver();
      check(Number.isSafeInteger(was.limited) && Number.isSafeInteger(was.refills),
        'Missing audio pressure counters');
      await audio.suspend();
      const at = frame();
      await until(() => frame() > at + 20, 'continued playback with suspended audio');
      check(driver().suspended > was.suspended && driver().resets > was.resets, 'Suspended audio stayed queued');
    }
    const priorPause = driver().resets;
    m.toggleMainLoop(0);
    check(driver().resets > priorPause, 'Pause did not drain output');
    const pausedTicks = workerLoop && [c._GetCoreTicksHigh(), c._GetCoreTicksLow()];
    const pausedFrame = frame();
    await wait(150);
    if (workerLoop) {
      check(frame() === pausedFrame, 'Queued iteration escaped pause');
      check(c._GetCoreTicksHigh() === pausedTicks[0] && c._GetCoreTicksLow() === pausedTicks[1],
        'Guest kept running after pause');
      await audio.resume();
    }
    const before = ticks();
    await wait(250);
    check(ticks() === before && m.supportsStates(), 'Pause or state support failed');
    if (gpu?.direct) {
      // With no guest frames being produced the visible canvas must remain
      // available to GameManager and to the toolbar's screenshot action.
      for (const source of ['canvas', 'retroarch']) {
        const shot = await Promise.race([e.takeScreenshot(source, 'png', 1), wait(5000)]);
        check(shot?.blob, 'Missing paused screenshot from ' + source);
        const bitmap = await createImageBitmap(shot.blob);
        check(bitmap.width === 640 && bitmap.height === 480, 'Lost the paused surface');
        bitmap.close();
      }
      check(ticks() === before, 'Screenshot advanced the game');
    }
    const state = m.getState();
    check(state.byteLength >= 64*1024*1024, 'Missing save payload');
    const pausedResets = driver().resets;
    check(!c._retro_unserialize(0, 0) && driver().resets === pausedResets, 'Rejected load changed audio');
    const sounds = window.outputStats.nonSilent;
    m.toggleMainLoop(1);
    await until(() => ticks() > before + 350000000, 'resume');
    try {
      await until(() => window.outputStats.nonSilent > sounds, 'new audio after resume');
    } catch (error) {
      throw Error(error.message + ' ' + JSON.stringify({frame:frame(), state:audio.state,
        sounds, scheduled:window.outputStats, driver:driver()}));
    }
    const later = ticks();
    const generation = c._GetLastLoadedCheckpointGeneration();
    const epoch = gpu?.epoch;
    const priorLoad = driver().resets;
    m.loadState(state);
    await until(() => c._GetLastLoadedCheckpointGeneration() !== generation, 'restore');
    const restored = (c._GetLastLoadedCoreTicksHigh()>>>0)*2**32 + (c._GetLastLoadedCoreTicksLow()>>>0);
    check(restored === before && ticks() < later, 'State did not rewind the guest');
    check(driver().resets > priorLoad, 'Rewind did not discard old audio');
    if (gpu) {
      check(gpu.epoch === epoch + 1, 'WebGPU did not invalidate the old timeline');
      const {draws, frames} = gpu;
      await until(() => gpu.active && gpu.frames > frames && gpu.draws > draws, 'new WebGPU images after restore');
    }
    check(c._DolphinWeb_ResetPressed() === 0, 'Reset was already pressed');
    const priorReset = driver().resets;
    m.restart();
    await until(() => c._DolphinWeb_ResetPressed() === 1, 'reset press');
    check(driver().resets > priorReset, 'Reset did not discard old audio');
    await until(() => c._DolphinWeb_ResetPressed() === 0, 'reset release');
    return {...measured, stateBytes:state.byteLength};
  }, values['early-start']);
  console.log({...results, fifoWarning});
  assert.ok(results.images >= 2, 'Expected two distinct nonuniform GameManager screenshots in the opening');
  if (direct) assert.ok(results.visibleImages >= 2, 'Expected changing pictures on the visible canvas');
  assert.ok(results.pictures > 0 && results.nonSilent > 0 && results.jitBlocks > 0);
  if (webgpu) assert.ok(direct ? results.readbacks === 0 : results.readbacks > 0);
  await closeDisc();
  await openDisc();
  assert.ok(await page.evaluate(async () => {
    const e = window.EJS_emulator;
    const state = await e.storage.states.get(e.getBaseFileName() + '.state');
    return state?.byteLength >= 64 * 1024 * 1024;
  }), 'Reopening did not find the toolbar save');
  // In worker mode inject a failure on the browser between ticks, after
  // the setter's fence. Other modes exercise failure inside the animation.
  assert.deepEqual(errors, []);
  await page.evaluate(worker => {
    const c = window.EJS_emulator.Module;
    c._retro_set_input_poll(0);
    if (worker) c._retro_run();
  }, renderer === 'webgpu-worker');
  // Report the last completed check on timeout. A retired worker cannot
  // service a second diagnostic fence, so never query it from the handler.
  try {
    await page.waitForFunction(() => {
      const {started, Module:c} = window.EJS_emulator;
      const state = window.shutdownCheck = {started, presenting:!!c.presentation?.stats.active,
        workers:c.PThread?.runningWorkers?.length};
      if (state.started || state.presenting) return false;
      state.capacity = c._retro_serialize_size() ?? 'unavailable';
      if (state.capacity !== 0) return false;
      state.stopped = c.UTF8ToString(c._GetCoreStatus()) === 'Stopped';
      return state.stopped;
    }, null, {timeout:20000});
  } catch (cause) {
    const state = await page.evaluate(() => window.shutdownCheck).catch(() => null);
    throw Error('Incomplete shutdown after missing poll ' + JSON.stringify({state, errors}), {cause});
  }
  await page.locator('output').filter({hasText:'Dolphin stopped'}).waitFor();
  await closeDisc();
  if (renderer === 'webgpu-worker') {
    // Verify the ordinary presentation path with no benchmark messages.
    await page.evaluate(() => { window.EJS_dolphinDiagnostics = false; });
    await openDisc();
    await page.waitForFunction(async () => {
      const {canvas} = window.EJS_emulator;
      const png = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
      const prior = window.pngSize;
      window.pngSize = png?.size;
      return prior > 0 && png?.size > 0 && prior !== png.size;
    }, null, {polling:200, timeout:30000});
    assert.equal(await page.evaluate(() => window.swapMessages), 0);
    // A lost renderer can never finish a pending field. Make any attempt to
    // fence the runtime observable even if the error handler catches it.
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => {
      const c = window.EJS_emulator.Module;
      window.fenced = false;
      c._DolphinWeb_Loop = () => { window.fenced = true; throw Error('Unexpected fence'); };
      window.replay.dispatchEvent(new MessageEvent('message', {data:{type:'wgpu-device-lost', reason:'fixture'}}));
      resolve();
    })));
    await page.locator('output').filter({hasText:'WebGPU stopped'}).waitFor({timeout:5000});
    assert.ok(await page.evaluate(() => {
      const e = window.EJS_emulator;
      return !window.fenced && !e.started && !e.Module.presentation.stats.active &&
        document.querySelector('#game').inert && !e.Module.PThread.runningWorkers.length &&
        e.Module.AL.currentCtx.audioCtx.state === 'closed';
    }));
    await closeDisc();
    // Lose the device after replay initializes, during a new JSPI boot.
    // Wait for the pending boot promise to reject, without resuming the guest.
    const loss = await ctx.newPage();
    await loss.addInitScript(() => {
      window.Worker = class extends Worker {
        constructor(url, options) {
          super(url, options);
          if (!String(url).endsWith('/dolphin-webgpu/replay.js')) return;
          this.addEventListener('message', ({data}) => {
            if (data.type !== 'ready') return;
            const inject = () => {
              const core = window.EJS_emulator.Module;
              if (!core.dolphinReady) return setTimeout(inject, 0);
              core.dolphinReady.then(() => { window.lateStart = true; },
                error => { window.rejected = error.message; });
              this.dispatchEvent(new MessageEvent('message',
                {data:{type:'wgpu-device-lost', reason:'boot fixture'}}));
            };
            setTimeout(inject, 0);
          });
        }
      };
    });
    await loss.goto(server.url);
    await loss.selectOption('#renderer', renderer);
    if (trial) await loss.evaluate(requestWorkerBoot, boot);
    await loss.locator('input').setInputFiles(disc);
    await loss.waitForFunction(() => window.rejected || window.lateStart);
    assert.ok(await loss.evaluate(() => {
      const e = window.EJS_emulator;
      return window.rejected === 'Dolphin instance retired' && !e.started &&
        !e.Module.presentation.stats.active && !e.Module.PThread.runningWorkers.length &&
        document.querySelector('output').textContent.startsWith('Startup failed');
    }));
    await loss.close();
  }
  assert.deepEqual(blocked, []);
  assert.deepEqual(errors, ['Dolphin Libretro: Missing frontend callbacks']);
}

// A blocked WASM call also blocks browser-side timers.
let timer;
try {
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Error('EmulatorJS browser test exceeded 120s')), 120000);
  });
  await Promise.race([runBrowser(), deadline]);
} finally {
  clearTimeout(timer);
  await browser?.close();
  server.close();
}
