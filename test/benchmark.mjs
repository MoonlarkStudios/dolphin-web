// Local comparison only. The disc and checkpoint go through file inputs.
// No file, screenshot, game ID or save data is written to the report.
import { chromium } from 'playwright';
import { readFileSync, statSync } from 'node:fs';
import { serve } from '../scripts/serve.mjs';
import { browserEngine, checkStagedTimer } from '../scripts/browser-engine.mjs';
import { summarizePresentation } from './presentation.mjs';
import { serveEmulatorJS } from '../scripts/serve-emulatorjs.mjs';
import { measureCanvas } from './measure-canvas.mjs';
import {observeWorkerOutput, prepareWorkerRegions, serveWorkerRegions} from './worker-regions.mjs';
import { observeAudioSchedule, summarizeAudio } from './audio-schedule.mjs';
import {observeRefill} from './refill.mjs';
import {checkRefillTrace, observeRefillTrace} from './refill-trace.mjs';
import {serviceMode, selectService, readService, checkService} from './worker-service.mjs';
import {preViBudget} from './guest-deadline.mjs';
import { measureSegments, segmentCount, summarizeStability } from './stability.mjs';
import { guestAssets, guestControls, guestVariant, dispatchVariants, compareGuest, measureGuest } from './guest.mjs';
import { beginGuestCpu, directEntry, supportsGuestCpu } from './guest-worker.mjs';
import { parseGuestSymbols } from './guest-cpu.mjs';
import { beginGuestTrace } from './guest-trace.mjs';
import {withGuestScheduler} from './guest-scheduler.mjs';
import {traceDisplay} from './guest-display.mjs';
import {traceAudio, observeContinuityController, observeContinuityWorklet} from './audio-continuity.mjs';
import {queueMode, traceQueue} from './display-queue.mjs';
import {traceMixer} from './audio-mixer.mjs';
import {traceReserve} from './audio-reserve.mjs';
import {traceStalls} from './admission-stalls.mjs';
import {traceValidation, validateReplayWorker} from './display-validation.mjs';
import {observeController, observeWorklet, startupReport} from './audio-startup.mjs';
import { parseSyncBudget } from './sync-budget.mjs';
import { joinPolicyCode } from './join/check.mjs';
import {regionMode, setRegionPolicy, waitForRegions} from './guest-regions.mjs';
import { beginReplayBudget, installReplayBudget } from './replay-budget.mjs';
import { beginBrowserProfile, gpuBudgets, installProfile, observeStandalone, setGpuBudget } from './profile.mjs';
import { observeDiscWrite } from './observe-disc.mjs';
import { chromiumOptions, requireHardware } from './chromium.mjs';

const { GAMECUBE_DISC:disc, GAMECUBE_STATE:state } = process.env;
const seconds = Number(process.env.BENCH_SECONDS ?? 12);
if (!Number.isInteger(seconds) || seconds < 4 || seconds > 600 || seconds % 4)
  throw Error('BENCH_SECONDS must be a multiple of four from 4 through 600');
const holdA = process.env.BENCH_HOLD_A === '1';
if (!disc || !state) throw Error('Set GAMECUBE_DISC and GAMECUBE_STATE to a matching disc and raw Dolphin save');
const targets = process.argv.length > 2 ? process.argv.slice(2) : ['emulatorjs', 'webgpu'];
const profile = process.env.BENCH_PROFILE;
const guest = profile === 'guest';
if (targets.includes('direct') && !guest)
  throw Error('Use BENCH_PROFILE=guest with the direct browser host');
const traceGuest = process.env.BENCH_TRACE === '1';
const control = process.env.BENCH_CONTROL;
const variantName = process.env.BENCH_VARIANT;
const variant = guestVariant(variantName, {guest, targets, control});
const workerRegions = variant?.build === 'worker-regions';
const pictures = process.env.BENCH_PICTURES === '1';
if (process.env.BENCH_PICTURES !== undefined &&
    (!pictures || !guest || !traceGuest || targets.length !== 1 || (!workerRegions && targets[0] !== 'direct')))
  throw Error('Use BENCH_PICTURES=1 with a traced direct or worker region guest replay only');
const recovery = process.env.BENCH_RECOVERY === '1';
if (process.env.BENCH_RECOVERY !== undefined &&
    (!recovery || !guest || targets.length !== 1 || targets[0] !== 'direct'))
  throw Error('Use BENCH_RECOVERY=1 with the direct guest profile only');
const sampleCpu = process.env.BENCH_CPU === '1';
if (process.env.BENCH_CPU !== undefined &&
    (!sampleCpu || !guest || !traceGuest || !targets.every(supportsGuestCpu)))
  throw Error('Use BENCH_CPU=1 with BENCH_PROFILE=guest BENCH_TRACE=1 and emulatorjs-worker, webgpu or direct');
if (process.env.BENCH_TRACE !== undefined && (!guest || !traceGuest))
  throw Error('Use BENCH_TRACE=1 with BENCH_PROFILE=guest only');
const stability = profile === 'stability';
const segments = segmentCount(process.env.BENCH_SEGMENTS, profile, seconds);
if (stability && targets.some(t => t !== 'emulatorjs-worker' && t !== 'emulatorjs-webgpu'))
  throw Error('Stability measurements require a direct EmulatorJS target');
if (guest && (!holdA || process.env.BENCH_SECONDS))
  throw Error('Guest replay requires BENCH_HOLD_A=1 and a fixed field count. Unset BENCH_SECONDS.');
const syncBudgetUs = process.env.BENCH_SYNC_US === undefined ? 0 : parseSyncBudget(process.env.BENCH_SYNC_US);
if (syncBudgetUs && (!pictures || control !== undefined || recovery))
  throw Error('Use BENCH_SYNC_US with a direct picture trace, regular timer and no other control');
const regions = regionMode(process.env.BENCH_REGIONS, {variant, control, traceGuest, sampleCpu, pictures, recovery});
const directRegions = variant?.build === 'direct-regions';
const inSession = directRegions || workerRegions;
const display = process.env.BENCH_DISPLAY === '1';
const scheduling = process.env.BENCH_SCHEDULER === '1';
if (process.env.BENCH_SCHEDULER !== undefined && (!scheduling || display ||
    !(variant?.returns || variant?.unmatched ? regions === 'diagnostic' :
      regions === 'on' && ['region-fe','region-msr','region-xer','region-rfi','region-continue'].includes(variantName))))
  throw Error('Use BENCH_SCHEDULER=1 with FE, MSR, XER, RFI or continuation timing or return diagnostics without display sampling');
const continuity = scheduling && regions === 'on' && ['region-rfi','region-continue'].includes(variantName);
const preViUs = preViBudget(process.env.BENCH_PRE_VI_US, {variant, scheduling});
const refill = process.env.BENCH_REFILL;
if (refill !== undefined && (!workerRegions || !continuity || !['normal','low'].includes(refill)))
  throw Error('Use BENCH_REFILL=normal|low only with the paired worker timing probes');
const refillTrace = process.env.BENCH_REFILL_TRACE;
if (refillTrace !== undefined && (refillTrace !== '1' || !refill))
  throw Error('Use BENCH_REFILL_TRACE=1 only with an explicit worker refill policy');
const lateProfile = process.env.BENCH_LATE_PROFILE;
if (lateProfile !== undefined && (lateProfile !== '1' || !refillTrace))
  throw Error('Use BENCH_LATE_PROFILE=1 only for separate refill diagnostics');
const service = serviceMode(process.env.BENCH_SERVICE, {variant, refill, refillTrace, lateProfile});
const archive = service ? {...variant, folder:'region-service/'} : variant;
const queue = queueMode(process.env.BENCH_QUEUE, display);
const split = process.env.BENCH_SPLIT;
const audioStart = process.env.BENCH_AUDIO_START;
if (variant?.mixer) {
  if (regions === 'diagnostic' ? split !== undefined || audioStart !== undefined :
      regions !== 'on' || split !== 'on' || !['measured','reserve'].includes(audioStart))
    throw Error('Use region-audio with direct diagnostics or split=on and measured|reserve');
} else if (audioStart !== undefined && (!split || !['observe','serviced'].includes(audioStart)))
  throw Error('Use BENCH_AUDIO_START=observe|serviced with BENCH_SPLIT=off|on');
if (split !== undefined && (queue !== 'bounded' || (!variant?.mixer && variantName !== 'region-fe') || regions !== 'on'))
  throw Error('Use BENCH_SPLIT only with bounded direct FE timing replays');
if (process.env.BENCH_DISPLAY !== undefined && (!display || !directRegions || regions === 'diagnostic'))
  throw Error('Use BENCH_DISPLAY=1 only with direct region timing replays');
const joinPolicy = process.env.BENCH_JOIN_POLICY;
if (joinPolicy !== undefined && (!variant?.joined || !pictures || control !== 'sync-idle' ||
    recovery || sampleCpu))
  throw Error('Use BENCH_JOIN_POLICY only with a matched join replay');
if (variant?.diagnostic && (!pictures || control !== 'sync-idle' || recovery || sampleCpu))
  throw Error('Use the census only with a direct sync-idle picture trace without sampling');
const directTargets = ['emulatorjs-webgpu', 'emulatorjs-worker'];
const controls = new Map([['inline-jit', ['webgpu']]]);
for (const key of gpuBudgets.keys()) controls.set(key, directTargets);
if (guest) {
  controls.set('unlimited', ['webgpu']);
  controls.set('sync-idle', workerRegions ? ['emulatorjs-worker'] : ['webgpu', 'direct']);
  for (const key of [...guestControls.keys(), ...dispatchVariants.keys(), 'replay-4'])
    controls.set(key, ['emulatorjs-worker']);
}
if (control !== undefined && (!profile || targets.some(t => !controls.get(control)?.includes(t))))
  throw Error('Invalid BENCH_CONTROL for this profile and target. See BENCHMARK.md.');
if (profile !== undefined && (!['on', 'no-capture', 'guest', 'stability'].includes(profile) ||
    targets.some(target => !['webgpu', 'emulatorjs-webgpu', 'emulatorjs-worker', 'direct'].includes(target))))
  throw Error('BENCH_PROFILE requires on, no-capture, guest or stability and direct WebGPU targets only');
const renderers = new Map([
  ['emulatorjs', 'software'],
  ['emulatorjs-webgpu', 'webgpu'],
  ['emulatorjs-worker', 'webgpu-worker'],
  ['emulatorjs-readback', 'webgpu-readback']
]);
if (targets.some(target => !renderers.has(target) && !['webgpu', 'software', 'direct'].includes(target))) {
  throw Error('Expected emulatorjs, emulatorjs-worker, emulatorjs-webgpu, emulatorjs-readback, webgpu, direct or software');
}
if (statSync(state).size <= 28 || statSync(state).size > 64 * 1024 * 1024 - 28)
  throw Error('Invalid checkpoint size');

async function startStandalone({renderer, holdA}) {
  const {openGameCube} = await import('/player/index.js');
  const game = await openGameCube(document.querySelector('#view'), document.querySelector('#disc').files[0],
    {renderer, onError: error => { window.sceneError = error.message; }});
  await game.setMuted(false);
  window.scene = {
    gameId:game.gameId,
    canvas:document.querySelector('#view iframe').contentDocument.querySelector('#screen'),
    restore:bytes => game.importState(bytes),
    ticks:() => game.metrics().ticks,
    regions:() => game.metrics().regions,
    stick(x) {
      const buttons = holdA ? ['A'] : [];
      if (x) buttons.push(x > 0 ? 'STICK_RIGHT' : 'STICK_LEFT');
      game.setPad(0, {buttons});
    },
    audioRunning:() => game.metrics().audioRunning,
    audioUnderruns:() => game.metrics().audioUnderruns,
    close:() => game.close()
  };
}

async function startRetroArch({holdA, stability, profileBeforeLoad}) {
  const e = window.EJS_emulator;
  if (!e?.started || e.getCore() !== 'dolphin') throw Error('EmulatorJS failed to boot');
  const {Module:c, gameManager:m} = e;
  const {identifyDisc} = await import('/disc.js');
  const gameId = await identifyDisc(document.querySelector('footer input[type=file]').files[0]);
  let expectedStick = 0;
  window.scene = {
    gameId, canvas:e.canvas,
    async restore(bytes) {
      // The sampler returns the stick to neutral but leaves A held. Every
      // warmup needs the same neutral controls, even in a reused player.
      if (holdA && stability) m.simulateInput(0, 8, 0);
      // Libretro accepts a bare core state. Prefix the exact StateHeader from
      // libretro/core.cpp. Dolphin still validates the original save payload.
      const data = new Uint8Array(28 + bytes.byteLength);
      data.set(new TextEncoder().encode('aff2fd53-1'));
      data.set(new Uint8Array(bytes, 0, 6), 16);
      new DataView(data.buffer).setUint32(24, bytes.byteLength, true);
      data.set(new Uint8Array(bytes), 28);
      const generation = c._GetLastLoadedCheckpointGeneration();
      // Reading generation has already drained the worker. Arm the native
      // counters here so profiling cannot block the first post-load tick.
      if (profileBeforeLoad) {
        if (!c._DolphinWeb_Profile(1)) throw Error('Cannot arm worker profile');
        window.scene.armedProfile = c;
      }
      m.loadState(data);
      const deadline = performance.now() + 15000;
      while (generation === c._GetLastLoadedCheckpointGeneration()) {
        if (performance.now() >= deadline) throw Error('RetroArch did not apply the checkpoint');
        await new Promise(resolve => setTimeout(resolve, 30));
      }
    },
    ticks() {
      if (!c._DolphinWeb_SyncField()) throw Error('Guest failed to finish field');
      return (c._GetCoreTicksHigh() >>> 0) * 2**32 + (c._GetCoreTicksLow() >>> 0);
    },
    stick(x) {
      if (!stability && expectedStick) {
        if (!c._DolphinWeb_SyncField()) throw Error('Guest failed to finish field');
        const stats = c.UTF8ToString(c._GetVideoStats());
        if (holdA && !(parseInt(stats.match(/ buttons:([0-9a-f]+)/)?.[1], 16) & 0x0100))
          throw Error('Dolphin did not observe the held A button');
        const actual = Number(stats.match(/ stick:(\d+),/)?.[1]);
        if (actual !== 128 + expectedStick * 101) throw Error('Dolphin did not observe the requested stick movement');
      }
      if (holdA) m.simulateInput(0, 8, 1);
      m.simulateInput(0, 16, x > 0 ? 32767 : 0);
      m.simulateInput(0, 17, x < 0 ? 32767 : 0);
      expectedStick = x;
    },
    audioRunning:() => !e.muted && c.AL.currentCtx?.audioCtx?.state === 'running',
    close() {
      if (holdA) m.simulateInput(0, 8, 0);
      c.pauseMainLoop();
    }
  };
}

// Only the loopback Playwright context can substitute the instrumented
// engine. Never serve it through the direct demo.
function directAssets() {
  checkStagedTimer(undefined, directRegions);
  const {js, wasm, symbolMap} = browserEngine(true, variantName);
  const symbols = sampleCpu && parseGuestSymbols(symbolMap.toString());
  const headers = {'Cross-Origin-Embedder-Policy':'require-corp', 'Cache-Control':'no-store'};
  const setup = 'globalThis.dolphinGuestTrace=' + traceGuest + ';globalThis.dolphinRecovery=' + recovery +
    ';globalThis.dolphinRegionDiagnostic=' + (regions === 'diagnostic') +
    ';globalThis.dolphinPictures=' + pictures + ';globalThis.dolphinSyncBudgetUs=' + syncBudgetUs +
    (variant?.unmatched ? ';globalThis.dolphinPreViUs=' + preViUs : '') +
    ';globalThis.dolphinJoinPolicy=' + joinPolicyCode(joinPolicy) + ';\n';
  const body = Buffer.concat([Buffer.from(setup), js]);
  const script = {body, headers, contentType:'text/javascript'};
  const assets = new Map([
    [directEntry, script],
    ['/player/engine.wasm', {body:wasm, headers, contentType:'application/wasm'}]
  ]);
  function instrument(path, transform) {
    const source = readFileSync('libretro-build/host-regions/' + path, 'utf8');
    assets.set('/player/' + path, {headers, contentType:'text/javascript', body:transform(source)});
  }
  if (queue) instrument('devices/replay.js', source => {
    const replay = traceQueue(source, queue, split);
    return split ? traceValidation(replay) : replay;
  });
  if (continuity) instrument('devices/audio.js', observeContinuityController);
  if (audioStart) {
    instrument('devices/audio.js', observeController);
    instrument('runtime.js', source => {
      const mixer = traceMixer(source, audioStart);
      if (!variant.mixer) return mixer;
      const timed = traceStalls(mixer);
      return audioStart === 'reserve' ? traceReserve(timed) : timed;
    });
  }
  if (directRegions && regions === 'off')
    assets.set('/player/region-build.js', {headers, contentType:'text/javascript',
      body:'export const beginRegions = null;'});
  if (control === 'sync-idle') {
    // Pass the fork's existing module option before CoreInit. Keep both
    // the generated glue and the ordinary runtime unchanged. The probe
    // reads the active config back at the end of replay.
    assets.set('/player/probe.js', script);
    assets.set(directEntry, {headers, contentType:'text/javascript', body:
      "import create from './probe.js'; export default options => create({...options, dolphinSyncOnSkipIdle:true});"});
  }
  return {symbols, assets};
}

async function trial(target, url, browser) {
  const linked = renderers.has(target);
  const ctx = await browser.newContext({serviceWorkers:'block', viewport:{width:1024, height:800}});
  const errors = [];
  const {assets, symbols} = target === 'direct' ? directAssets() :
    guest ? guestAssets({linked, trace:traceGuest, sampleCpu, variant:archive, regions}) : {};
  if (control === 'replay-4') installReplayBudget(assets);
  const result = Promise.withResolvers();
  let optionalCacheAbsent = false;
  await ctx.route('**/*', route => {
    const request = route.request();
    if (request.url().startsWith(url) && ['GET','HEAD'].includes(request.method())) {
      const asset = guest && assets.get(new URL(request.url()).pathname);
      return asset ? route.fulfill(asset) : route.continue();
    }
    errors.push('Unexpected external request');
    return route.abort();
  });
  // Give both arms an identical cold preparation, then open a fresh player
  // on the same origin so that the warm trial sees the cached modules.
  let cold;
  if (regions && !inSession) {
    const seed = await ctx.newPage();
    seed.on('pageerror', error => errors.push(error.message));
    await seed.addInitScript(observeStandalone, control);
    await seed.addInitScript(setRegionPolicy, true);
    await seed.goto(url);
    await seed.evaluate(() => {
      const input = document.createElement('input');
      input.type = 'file';
      input.id = 'disc';
      document.body.appendChild(input);
    });
    await seed.locator('#disc').setInputFiles(disc);
    await seed.evaluate(startStandalone, {renderer:'webgpu', holdA});
    cold = await waitForRegions(seed, true);
    await seed.evaluate(() => window.scene.close());
    await seed.close();
    if (errors.length) throw Error(errors[0]);
  }
  const page = await ctx.newPage();
  if (regions && !inSession) await page.addInitScript(setRegionPolicy, regions !== 'off');
  if (linked && traceGuest) await page.addInitScript(enabled => {
    window.dolphinGuestTrace = true;
    window.dolphinPictures = enabled;
  }, pictures);
  if (guest && guestControls.has(control))
    await page.addInitScript(value => { window.dolphinGuestControl = value; }, guestControls.get(control));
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
    if (guest && msg.text().startsWith('[guest-profile]')) result.resolve(msg.text().slice(15));
    if (process.env.VERBOSE && !msg.text().startsWith('[s27-')) console.log(msg.text().slice(0,220));
    if (/Dolphin Libretro:|block not installed|Aborted\(|Failed to start game/.test(msg.text())) errors.push(msg.text());
  });
  if (linked) {
    await page.addInitScript(() => { window.EJS_dolphinDiagnostics = true; });
    await page.addInitScript(observeDiscWrite, workerRegions);
  }
  else if (profile) await page.addInitScript(observeStandalone, display ? {control, display, split} : control);
  if (stability || workerRegions) await page.addInitScript(observeAudioSchedule);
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
    await page.selectOption('#renderer', renderers.get(target));
    await page.locator('footer input[type=file]').setInputFiles(disc);
    await page.waitForFunction(() => /^(Running|Startup failed)/.test(document.querySelector('output').textContent));
    await page.evaluate(startRetroArch, {holdA, stability,
      profileBeforeLoad:workerRegions && continuity && !lateProfile});
  } else {
    await page.locator('#disc').setInputFiles(disc);
    await page.evaluate(startStandalone, {renderer:target === 'direct' ? 'webgpu' : target, holdA});
  }
  const bootMs = Math.round(performance.now() - launch);
  if (errors.length) throw Error(errors[0]);
  const {backingStorageSize} = await cdp.send('Runtime.getHeapUsage');
  const write = await page.evaluate(() => window.discWrite);
  if (linked && write?.bytes !== statSync(disc).size) throw Error('Disc write not observed');
  let prepared;
  if (workerRegions) await page.evaluate(prepareWorkerRegions);
  if (inSession && regions !== 'off') {
    await page.waitForFunction(() => window.scene.regions()?.state &&
      window.scene.regions().state !== 'preparing', undefined, {timeout:180000});
    prepared = await page.evaluate(() => window.scene.regions());
    if (prepared.state !== 'ready') throw Error('In-session region preparation ' + prepared.state);
  }
  const warm = regions && regions !== 'off' && !inSession ? await waitForRegions(page, false) : undefined;
  if (!warm) await page.waitForTimeout(3000);
  // The FIFO reads this atomic setting on every idle loop, including after restore.
  if (gpuBudgets.has(control)) await page.evaluate(setGpuBudget, gpuBudgets.get(control));
  await page.locator('#state').setInputFiles(state);
  const metrics = await measureSegments(segments, async () => {
    const sample = await measureSegment(target, page, browser, cdp, result, symbols);
    if (errors.length) throw Error(errors[0]);
    return sample;
  });
  const failure = await page.evaluate(async () => {
    await window.scene.close();
    return window.sceneError;
  });
  if (failure || errors.length) throw Error(failure || errors[0]);
  return {
    target, browser:browser.version(), bootMs, holdA, ...(control && {control}),
    ...(variantName && {variant:variantName}),
    ...(regions && {preparation:{mode:regions, cold, warm, prepared}}),
    ...(!linked && target !== 'direct' && {optionalCacheAbsent}),
    ...(linked && {discShared:write.shared, discWriteMs:Math.round(write.ms*100)/100,
      startupBackingMiB:Math.round(backingStorageSize/1048576)}),
    ...metrics
  };
}

async function measureSegment(target, page, browser, cdp, result, symbols) {
  const linked = renderers.has(target);
  const browserHost = target === 'direct';
  const gpuMode = browserHost || (linked && renderers.get(target) !== 'software');
  const finishCpu = symbols && await beginGuestCpu(browser, cdp, symbols, target);
  const trace = traceGuest && await beginGuestTrace(browser);
  const screen = display && await traceDisplay(page, trace);
  if (refill) await page.evaluate(observeRefill, refill);
  if (refillTrace) await page.evaluate(observeRefillTrace);
  if (service) await page.evaluate(selectService, service);
  const output = continuity && await traceAudio(page, trace, browserHost);
  const finishTrace = screen?.finish ?? output?.finish ?? trace;
  const readAudio = () => page.evaluate(() => {
    const player = document.querySelector('#view iframe').contentWindow;
    return {...player.audioStartup(), mixer:player.mixerStartup};
  });
  const audioEpoch = audioStart && (await readAudio()).epoch;
  await page.evaluate(async () => {
    const bytes = await document.querySelector('#state').files[0].arrayBuffer();
    if (new TextDecoder().decode(new Uint8Array(bytes, 0, 6)) !== window.scene.gameId)
      throw Error('Checkpoint is for another game');
    window.beginAudioWindow?.();
    await window.scene.restore(bytes);
  });
  if (!guest) await page.waitForTimeout(5000);
  if (browserHost) await page.waitForFunction(() =>
    document.querySelector('#view iframe').contentWindow.directStats?.epoch > 0);
  const gpuStats = () => page.evaluate(() => window.EJS_emulator?.Module.presentation.stats ??
    document.querySelector('#view iframe').contentWindow.directStats);
  const before = gpuMode && await gpuStats();
  const replay = control === 'replay-4' && await beginReplayBudget(page);
  if (profile) await page.evaluate(installProfile, profile);
  const finish = profile && await beginBrowserProfile(browser, cdp);
  if (workerRegions) await page.evaluate(observeWorkerOutput);
  const capture = scheduler => measureGuest(page, result.promise, guestControls.get(control),
    {linked:linked || browserHost, finishTrace, finishCpu, variant, pacing:control, joinPolicy, regions,
      expectedRecovery:browserHost ? recovery : undefined, pictures, syncBudgetUs, preViUs, scheduler});
  const metrics = scheduling ? await withGuestScheduler(browser, capture) : guest ? await capture() :
    await page.evaluate(measureCanvas, {seconds, clockHz:486000000, captureVideo:profile !== 'no-capture'});
  if (profile) metrics.profile.browser = await finish();
  if (output) metrics.profile.continuity = output.summary();
  if (refill) {
    const {refill:result, gameplay} = metrics.profile.continuity;
    checkRefillTrace(result, gameplay, Boolean(refillTrace));
    if (service) {
      result.service = await page.evaluate(readService);
      checkService(result.service, service);
    }
  }
  if (workerRegions) {
    metrics.profile.presentation = summarizePresentation(metrics.profile.presentation);
    metrics.profile.audio = summarizeAudio(metrics.profile.audio);
  }
  if (audioStart) metrics.profile.startup = startupReport(audioEpoch, await readAudio(), audioStart);
  if (stability) Object.assign(metrics, summarizeStability(metrics.audio, metrics.presentation, seconds));
  if (profile && linked) {
    const {calls, workerCalls} = metrics.profile.run;
    if (workerCalls !== (target === 'emulatorjs-worker' ? calls : 0))
      throw Error('RetroArch ran on the wrong thread');
  }
  if (gpuMode) {
    if (browserHost) {
      const {from, to} = metrics.profile;
      await page.waitForFunction(end => document.querySelector('#view iframe').contentWindow.swaps.at(-1)?.at > end, to);
      const frames = await page.evaluate(() => document.querySelector('#view iframe').contentWindow.swaps);
      metrics.profile.presentation = summarizePresentation({from, to, frames});
      if (screen) metrics.profile.display = screen.summarize(frames, before.dropped, queue);
      if (split) metrics.profile.display.validationScopes = await page.evaluate(validateReplayWorker);
      delete metrics.profile.from;
      delete metrics.profile.to;
    }
    const after = await gpuStats();
    if (!before?.active || !after?.active || !before.epoch || before.epoch !== after.epoch)
      throw Error('WebGPU replay unavailable');
    const direct = browserHost || target === 'emulatorjs-webgpu' || target === 'emulatorjs-worker';
    if (before.direct !== direct || after.direct !== direct) throw Error('Wrong presentation path');
    const gpu = {direct};
    if (replay) gpu.replay = await replay();
    if (segments > 1) gpu.epoch = before.epoch;
    if (stability || browserHost || workerRegions) {
      for (const key of ['dropped', 'byTimer', 'byLate', 'byNoBeginFrame']) {
        gpu[key] = after[key] - before[key];
        if (!Number.isSafeInteger(gpu[key]) || gpu[key] < 0) throw Error('Invalid presentation counter ' + key);
      }
    }
    for (const key of ['draws', 'presents', 'frames', 'readbacks', 'missPipe', 'missBg', 'skipDraw'])
      gpu[key] = after[key] - before[key];
    if (!(gpu.draws > 0 && gpu.presents > 0 && gpu.frames > 0)) throw Error('No WebGPU progress');
    if (direct ? after.readbacks !== 0 : !(gpu.readbacks > 0)) throw Error('Unexpected framebuffer transfers');
    if (gpu.missPipe !== 0 || gpu.missBg !== 0 || gpu.skipDraw !== 0)
      throw Error('Incomplete WebGPU replay ' + JSON.stringify(gpu));
    metrics.gpu = gpu;
  }
  return metrics;
}

async function run(target) {
  // Chromium fetches AudioWorklet modules outside the Playwright route.
  const observe = continuity ? observeContinuityWorklet : audioStart && observeWorklet;
  const transform = observe && ((route, body) => route === '/player/devices/audio-worklet-processor.js'
    ? observe(body.toString()) : body);
  const server = await (workerRegions ? serveWorkerRegions() : renderers.has(target) ? serveEmulatorJS() :
    serve(0, {direct:target === 'direct', regions:directRegions, transform}));
  let browser, timer;
  try {
    browser = await chromium.launch(chromiumOptions());
    await requireHardware(browser, !['emulatorjs', 'software'].includes(target));
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error(target + ' benchmark timed out')),
        (regions ? 540 : guest ? 150 : (seconds + 20) * segments + 68) * 1000);
    });
    return await Promise.race([trial(target, server.url, browser), deadline]);
  } finally {
    clearTimeout(timer);
    await browser?.close();
    server.close();
  }
}

let reference;
for (const target of targets) {
  const metrics = await run(target);
  console.log(JSON.stringify(metrics));
  if (guest && reference) compareGuest(reference, metrics.guest);
  reference ??= metrics.guest;
}
