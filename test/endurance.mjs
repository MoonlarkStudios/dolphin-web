// SPDX-License-Identifier: GPL-2.0-or-later
import {core, verifyPackage} from '../scripts/player-package.mjs';
import {readFileSync, statSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {serveFiles} from '../scripts/serve.mjs';
import {chromiumOptions, requireHardware} from './chromium.mjs';
import {observeAudioSchedule, audioCoverage} from './audio-schedule.mjs';
import {restoreGame, startGameplay} from './endurance-session.mjs';
import {audioRestoreReport, observeAudioRestore, prefixSeconds} from './audio-restore.mjs';
import {checkWorkerBoot, requestWorkerBoot, workerBootOptions} from './worker-boot.mjs';
import {beginRestoreIo, endRestoreIo} from './restore-io.mjs';
import {restoreMarks, traceRestoreCompiler} from './restore-compiler.mjs';
import {armDelivery, deliveryTrial, detachDelivery, summarizeDelivery} from './audio-delivery/trial.mjs';
import {functionTarget, functionTrial} from './region-function-trial.mjs';
import {planDigest, savePlan, splitStudy, studyInput} from './region-split/study.mjs';
import {profileDispatch} from './region-split/dispatch.mjs';
import {armRegionTrial} from './restore-region-trial.mjs';
import {armStartup, observeStartup, startupReport} from './startup-audio.mjs';
import {observeDisplay} from './endurance-display.mjs';

function toggle(name, value = '0') {
  if (value !== '0' && value !== '1') throw Error(name + ' must be 0 or 1');
  return value === '1';
}

export function options({GAMECUBE_DISC:disc, GAMECUBE_STATE:save, ENDURANCE_BUNDLE:bundle,
  ENDURANCE_CPU_THREAD:thread, ENDURANCE_GPU_IDLE:gpuIdle, ENDURANCE_SYNC_ON_IDLE:sync,
  ENDURANCE_TRANSLATION_PACING:pacing, ENDURANCE_AUDIO_DELIVERY:delivery,
  ENDURANCE_STARTUP_AUDIO:startup, ENDURANCE_DISPLAY:display, ENDURANCE_AUDIO_TRACE:audioTrace, ENDURANCE_RESTORE_PROFILE:profile,
  ENDURANCE_RESTORE_REGIONS:regions, ENDURANCE_FUNCTION_BYTES:target, ENDURANCE_SPLIT_BYTES:split,
  ENDURANCE_DISPATCH_PROFILE:dispatch, ENDURANCE_SPLIT_RECORD:record,
  ENDURANCE_SPLIT_PLAN:plan, ENDURANCE_SPLIT_POLICY:policy,
  ENDURANCE_SECONDS:duration = '1800', ENDURANCE_SEGMENT_SECONDS:segment = duration}) {
  if (!bundle || !save || !/\.(iso|gcm|rvz)$/i.test(disc ?? ''))
    throw Error('Set ENDURANCE_BUNDLE, GAMECUBE_DISC (ISO/GCM/RVZ) and GAMECUBE_STATE (raw save)');
  const seconds = Number(duration);
  if (!Number.isInteger(seconds) || seconds < 30 || seconds > 86400 || seconds % 30)
    throw Error('ENDURANCE_SECONDS must be a multiple of 30 between 30 and 86400');
  const segmentSeconds = Number(segment);
  if (!Number.isInteger(segmentSeconds) || segmentSeconds < 30 || segmentSeconds % 30 || seconds % segmentSeconds)
    throw Error('ENDURANCE_SEGMENT_SECONDS must divide ENDURANCE_SECONDS in multiples of 30');
  if (audioTrace !== undefined && !prefixSeconds(audioTrace) && !['0','1'].includes(audioTrace))
    throw Error('ENDURANCE_AUDIO_TRACE must be 0, 1, early, passive, producer or fields');
  const restoreProfile = toggle('ENDURANCE_RESTORE_PROFILE', profile);
  if (restoreProfile && audioTrace !== 'fields')
    throw Error('ENDURANCE_RESTORE_PROFILE requires ENDURANCE_AUDIO_TRACE=fields');
  if (regions !== undefined && !restoreProfile)
    throw Error('ENDURANCE_RESTORE_REGIONS requires ENDURANCE_RESTORE_PROFILE=1');
  if (split !== undefined && target !== undefined) throw Error('Select one function size experiment');
  const functionBytes = split === undefined ? functionTarget(target) : functionTarget(split, 'ENDURANCE_SPLIT_BYTES');
  if (functionBytes !== undefined && regions !== undefined)
    throw Error('Function trials require normal region dispatch');
  const startupAudio = toggle('ENDURANCE_STARTUP_AUDIO', startup);
  if (audioTrace === 'early' && (startupAudio || segmentSeconds !== seconds || functionBytes !== undefined))
    throw Error('Early restore requires one segment without a startup or function trial');
  if (delivery !== undefined && !['control','worklet'].includes(delivery))
    throw Error('ENDURANCE_AUDIO_DELIVERY must be control or worklet');
  if (delivery && (!['early', 'passive'].includes(audioTrace) || segmentSeconds !== seconds ||
      functionBytes !== undefined || pacing === '1'))
    throw Error('Audio delivery requires one early or passive restore without compiler trials');
  const dispatchProfile = toggle('ENDURANCE_DISPATCH_PROFILE', dispatch);
  if (dispatchProfile && (!restoreProfile || split === undefined))
    throw Error('ENDURANCE_DISPATCH_PROFILE requires restore profiling and the split worker');
  const study = splitStudy({record, plan, policy}, {split, dispatchProfile, segments:seconds / segmentSeconds});
  return {disc, save, bundle, seconds, segmentSeconds, restoreProfile, dispatchProfile,
    functionBytes, split:split !== undefined, study,
    ...(regions !== undefined && {restoreRegions:toggle('ENDURANCE_RESTORE_REGIONS', regions)}),
    ...workerBootOptions({gpuIdle,
      cpuThread:thread === undefined ? undefined : toggle('ENDURANCE_CPU_THREAD', thread),
      syncOnIdle:sync === undefined ? undefined : toggle('ENDURANCE_SYNC_ON_IDLE', sync)}),
    display:toggle('ENDURANCE_DISPLAY', display),
    startupAudio, audioDelivery:delivery, paceTranslation:toggle('ENDURANCE_TRANSLATION_PACING', pacing),
    audioTrace:prefixSeconds(audioTrace) ? audioTrace : audioTrace === '1'};
}

// Only public bundle files and the normal demo entry point go on loopback.
// File inputs in a fresh browser context carry the disc and save.
export function release(directory) {
  const verified = verifyPackage(directory);
  const routes = new Map([['/', 'emulatorjs/index.html'], ['/player.js', 'emulatorjs/player.js'],
    ...verified.routes]);
  return {...verified, routes};
}

// Linux RSS includes shared pages. Keep renderer and GPU processes separate
// from each other and from the main JS isolate. No process IDs in reports.
export function rss(processes, read = readFileSync) {
  const total = type => {
    const group = processes.filter(p => p.type.toLowerCase() === type);
    if (!group.length) return null;
    let bytes = 0;
    for (const {id} of group) {
      try {
        const match = read('/proc/' + id + '/status', 'utf8').match(/^VmRSS:\s+(\d+) kB$/m);
        if (!match) return null;
        bytes += Number(match[1]) * 1024;
      } catch { return null; } // Worker teardown or procfs unavailable.
    }
    return bytes;
  };
  return {rendererRss:total('renderer'), gpuRss:total('gpu')};
}

export function summarize(windows) {
  const sum = fn => windows.reduce((value, row) => value + fn(row), 0);
  const seconds = windows.at(-1).wallSeconds;
  const memory = {};
  for (const field of Object.keys(windows[0].memory)) {
    const values = windows.map(w => w.memory[field]);
    const first = values[0], last = values.at(-1);
    memory[field] = {first, last, peak:values.every(Number.isFinite) ? Math.max(...values) : null};
  }
  const failures = [];
  for (const [key, ok] of Object.entries({
    progress:w => w.seconds > 0 && w.speedPercent > 0 && w.chained > 0,
    input:w => w.input.a && w.input.x === w.input.expectedX,
    display:w => w.video.samples >= 2 && w.video.changes > 0,
    audio:w => w.audio.nonSilent > 0 && w.audio.driver.submitted > 0 &&
      w.audio.driver.resets === 0 && w.audio.driver.suspended === 0
  })) {
    const missed = windows.flatMap((w, i) => ok(w) ? [] : [i + 1]);
    if (missed.length) failures.push({key, windows:missed});
  }
  return {seconds, windows:windows.length, speedPercent:sum(w => w.seconds * w.speedPercent) / seconds,
    chained:sum(w => w.chained), changedSamples:sum(w => w.video.changes),
    audioUncoveredMs:sum(w => w.audio.uncoveredMs),
    rejected:sum(w => w.audio.driver.rejected), restarts:sum(w => w.audio.driver.restarts),
    memory, failures};
}

// A trapped pthread can signal the main thread before Chromium delivers
// its actual exception. Keep both signals without logging console payloads,
// paths or game content. Use the matching module to resolve code frames.
export function failureSignal(value) {
  const text = String(value?.stack || value?.message || value).slice(0, 8192);
  const operation = text.match(/\[endurance:([a-z-]{1,24})\]/)?.[1];
  const lower = text.toLowerCase();
  const kind = ['aborted(oom)', 'out of memory', 'cannot enlarge memory', 'allocation failed',
    'bad_alloc', 'memory access out of bounds', 'table index is out of bounds',
    'function signature mismatch', 'unreachable', 'maximum call stack', 'stack overflow',
    'unwind', 'aborted(', 'runtimeerror', 'rangeerror', 'typeerror', 'worker sent an error!',
    'dolphin libretro:', 'retained resampler history', 'continuity lost', 'timeout'].find(t => lower.includes(t));
  const frames = [];
  for (const [, module, fn, offset] of text.matchAll(/(?:wasm:\/\/wasm\/([\da-f]+):)?wasm-function\[(\d+)\]:(0x[\da-f]+)/gi)) {
    frames.push({module, fn:Number(fn), offset});
    if (frames.length === 10) break;
  }
  return {operation, kind:kind ?? 'other', frames};
}

export function observeFailures(page, events, onFifoWarning) {
  const record = (source, detail) => {
    if (events.length < 8) events.push({source, ...failureSignal(detail)});
  };
  // Playwright delivers worker exceptions as page errors. The Emscripten
  // error handler also reports a worker crash through printErr.
  page.on('pageerror', error => record('pageerror', error));
  page.on('crash', () => record('renderer', 'crash'));
  page.on('console', msg => {
    const text = msg.text();
    if (text.includes('GFX FIFO: Unknown Opcode')) onFifoWarning?.();
    if (/worker sent an error!|Dolphin Libretro:|retained resampler history|block not installed|Aborted\(|Failed to start game/.test(text))
      record('console', text);
  });
}

// Keep the original continuous report distinct from a series of shorter
// timelines. A failed segment still fails the entire experiment.
export async function measurePlayback({seconds, segmentSeconds}, play, emit) {
  const segments = seconds / segmentSeconds;
  let measured = 0;
  const failedSegments = [];
  for (let segment = 1; segment <= segments; ++segment) {
    const report = segments === 1 ? emit : row => emit({...row, segment});
    const summary = await play(segmentSeconds, report, segment);
    measured += summary.seconds;
    if (summary.failures.length || summary.seconds < segmentSeconds) failedSegments.push(segment);
    report({event:segments === 1 ? 'summary' : 'segment', ...summary});
  }
  if (segments > 1) emit({event:'replay-summary', segments, segmentSeconds, measured, failedSegments});
  return failedSegments.length === 0;
}

async function run(browser, url, config, emit, diagnostic) {
  await requireHardware(browser, true);
  const ctx = await browser.newContext({serviceWorkers:'block', viewport:{width:1024, height:800}});
  let error, archives = 0;
  await ctx.route('**/*', route => {
    const req = route.request();
    if (req.url().startsWith(url) && ['GET', 'HEAD'].includes(req.method())) return route.continue();
    error = 'Unexpected request';
    return route.abort();
  });
  const page = await ctx.newPage();
  // Record only the phase of the first warning. Never copy the pointer,
  // FIFO contents, or any other text from the guest into the report.
  let launch, warned = false;
  observeFailures(page, diagnostic.events, () => {
    if (!warned) emit({event:'fifo-warning', stage:diagnostic.stage, segment:diagnostic.segment,
      ...(launch !== undefined && {sinceLaunchMs:Math.round(performance.now() - launch)})});
    warned = true;
  });
  const verify = () => {
    if (error || diagnostic.events.length || archives !== 1)
      throw Error(error ?? (diagnostic.events.length ? 'Browser reported a failure' : 'Expected one regular archive'));
  };
  page.on('response', res => {
    if (res.status() >= 400) error = 'HTTP ' + res.status();
    if (res.url() === url + core && res.status() === 200) ++archives;
  });
  const cdp = await ctx.newCDPSession(page);
  const system = await browser.newBrowserCDPSession();
  const memory = async () => {
    const {usedSize, backingStorageSize} = await cdp.send('Runtime.getHeapUsage');
    const {processInfo} = await system.send('SystemInfo.getProcessInfo');
    return {jsUsed:usedSize, jsBacking:backingStorageSize,
      ...(process.platform === 'linux' && rss(processInfo))};
  };
  await page.addInitScript(observeAudioSchedule);
  // Ordinary playback transfers only aggregate coverage. An explicit restore
  // trace also transfers bounded timing data from the first window.
  await page.addInitScript({content:'window.enduranceCoverage = ' + audioCoverage.toString()});
  if (config.display) await page.addInitScript({
    content:'window.EJS_dolphinDiagnostics = true; window.enduranceDisplay = ' + observeDisplay.toString()
  });
  await page.goto(url);
  await page.selectOption('#renderer', 'webgpu-worker');
  const {cpuThread, gpuSpinUs, syncOnIdle, paceTranslation} = config;
  const audio48k = config.audioDelivery !== undefined;
  const trial = audio48k || cpuThread !== undefined || gpuSpinUs !== undefined || syncOnIdle !== undefined || paceTranslation;
  if (trial) await page.evaluate(requestWorkerBoot, {cpuThread, gpuSpinUs, syncOnIdle, paceTranslation, audio48k});
  if (config.startupAudio) await page.evaluate(`(${armStartup})(${observeStartup})`);
  launch = performance.now();
  await page.locator('footer input[type=file]').setInputFiles(config.disc);
  await page.waitForFunction(() => /^(Running|Startup failed)/.test(document.querySelector('output').textContent),
    null, {timeout:90000});
  if (await page.locator('output').textContent() !== 'Running') throw Error('Worker startup failed');
  const bootMs = Math.round(performance.now() - launch);
  const activeSync = await page.evaluate(checkWorkerBoot, trial);
  if (syncOnIdle !== undefined && activeSync !== syncOnIdle) throw Error('SyncOnSkipIdle mismatch');
  if (audio48k) await page.evaluate(worklet => {
    const c = window.EJS_emulator.Module;
    const driver = JSON.parse(c.UTF8ToString(c._DolphinWeb_AudioStats()));
    if (driver.rate !== 48000 || c.AL.currentCtx.audioCtx.sampleRate !== 48000 ||
        Boolean(c._DolphinGuestAudioProduction) !== worklet)
      throw Error('[endurance:delivery-mode]');
  }, config.audioDelivery === 'worklet');
  emit({event:'booted', bootMs, syncOnIdle:activeSync, ...(audio48k && {outputRate:48000})});
  if (config.audioTrace !== 'early') await waitForCompiler(page, diagnostic);
  if (config.startupAudio)
    emit({event:'startup', ...startupReport(await page.evaluate(() => window.finishStartup()))});
  const playback = (seconds, report, segment) => {
    diagnostic.segment = segment;
    return playFromSave({page, config, diagnostic, memory, verify}, seconds, report);
  };
  if (!await measurePlayback(config, playback, emit)) process.exitCode = 1;
}

async function waitForCompiler(page, diagnostic) {
  diagnostic.stage = 'compiler';
  await page.waitForFunction(() => {
    const state = window.EJS_emulator?.Module?.dolphinRegions?.()?.state;
    return (state && state !== 'preparing') || window.EJS_emulator?.failedToStart;
  }, null, {timeout:180000, polling:500});
}

function preparationMetrics(page, config) {
  return page.evaluate(target => {
    const regions = window.EJS_emulator?.Module?.dolphinRegions?.();
    if (regions?.state !== 'ready') throw Error('Compiler preparation failed');
    const {functions, entries, codeBytes, declined, invalid, deferred, refused, stale} = regions;
    const regionCounts = {entries, codeBytes, declined, invalid, deferred, refused, stale};
    const result = {prepareMs:regions.ms, warmed:regions.warmed, regionCounts,
      assemblyFallback:regions.assemblyFallback, translationPacing:regions.translationPacing};
    if (target !== undefined) {
      if (functions?.target !== target) throw Error('Missing region function trial');
      result.regionFunctions = {...functions, ...regionCounts};
    }
    return result;
  }, config.functionBytes);
}

async function playFromSave({page, config, diagnostic, memory, verify}, seconds, emit) {
  verify();
  diagnostic.stage = 'restore';
  delete diagnostic.index;
  const early = config.audioTrace === 'early';
  const preparation = early ? {} : await preparationMetrics(page, config);
  if (config.split) {
    const {splits, fragments, selection} = preparation.regionFunctions;
    const expectSplit = config.functionBytes > 0 && config.study?.mode !== 'none';
    if (!splits?.logical || splits.physical !== fragments ||
        selection?.mode !== config.study?.mode || (expectSplit ? !splits.expanded : splits.expanded !== 0))
      throw Error('Unconfirmed split function setting or incomplete queue');
  }
  await page.evaluate(() => {
    document.body.append(Object.assign(document.createElement('input'), {type:'file', hidden:true, id:'save'}));
  });
  await page.locator('#save').setInputFiles(config.save);
  const restore = async () => {
    if (config.restoreProfile) await page.evaluate(beginRestoreIo);
    if (config.audioDelivery === 'worklet') preparation.deliverySetupMs = await armDelivery(page);
    if (config.audioTrace)
      await observeAudioRestore(page, config.audioTrace, config.restoreProfile ? restoreMarks : undefined);
    if (config.restoreRegions !== undefined) await page.evaluate(armRegionTrial, config.restoreRegions);
    await page.evaluate(restoreGame, config.display);
    if (config.audioDelivery === 'worklet')
      preparation.deliveryDetachMs = await detachDelivery(page, prefixSeconds(config.audioTrace));
    // On a failed restore the runner discards the entire browser.
    if (config.restoreProfile) preparation.io = await page.evaluate(endRestoreIo);
  };
  if (config.dispatchProfile) {
    const result = await profileDispatch(page, config.archive, restore);
    preparation.compiler = result.compiler;
    preparation.dispatch = result.summary;
    if (config.study?.mode === 'record') {
      config.recorded = await page.evaluate(frames =>
        window.EJS_emulator.Module.recordSplitPlan(frames), result.owners);
      preparation.planSha256 = planDigest(config.recorded);
    }
  } else if (config.restoreProfile) {
    preparation.compiler = await traceRestoreCompiler(page.context().browser(), restore);
  } else await restore();
  if (early) {
    await waitForCompiler(page, diagnostic);
    Object.assign(preparation, await preparationMetrics(page, config));
  }
  if (Boolean(preparation.translationPacing) !== config.paceTranslation)
    throw Error('Unexpected translation pacing mode');
  if (config.restoreRegions !== undefined) await page.evaluate(() => window.confirmRegionTrial());
  verify();
  diagnostic.stage = 'baseline';
  const initial = await page.evaluate(startGameplay, seconds / 30);
  emit({event:'restored', ...preparation, ...initial, memory:{...initial.memory, ...await memory()}});
  const windows = [];
  for (let i = 0; i < seconds / 30; ++i) {
    verify();
    diagnostic.stage = 'playback';
    diagnostic.index = i + 1;
    const {trace, regionTrial, ...row} = await page.evaluate(index => window.enduranceWindow(index), i);
    if (config.audioTrace && i === 0) row.audio.restore = audioRestoreReport(trace, row.audio, config.audioTrace);
    else if (trace !== undefined) throw Error('Unexpected restore audio trace');
    if (i === 0 && config.restoreRegions !== undefined) {
      if (regionTrial?.enabled !== config.restoreRegions) throw Error('Missing restore region result');
      row.audio.restore.regions = regionTrial;
    }
    diagnostic.stage = 'memory';
    Object.assign(row.memory, await memory());
    verify();
    windows.push(row);
    emit({event:'window', index:i + 1, ...row});
  }
  if (config.audioDelivery === 'worklet') {
    diagnostic.stage = 'delivery';
    emit({event:'delivery', ...await summarizeDelivery(page)});
    verify();
  }
  return summarize(windows);
}

async function main() {
  const config = options(process.env);
  const save = statSync(config.save);
  if (!save.isFile() || save.size <= 28 || save.size > 64 * 1024 * 1024 - 28 || !statSync(config.disc).isFile())
    throw Error('Invalid disc or checkpoint');
  const {chromium} = await import('playwright');
  const {routes, version, manifestSha256} = release(config.bundle);
  const study = studyInput(config.study);
  const trial = functionTrial(routes, config.functionBytes, config.split, study);
  const delivery = config.audioDelivery === 'worklet' && deliveryTrial(routes);
  if (config.dispatchProfile) config.archive = trial.digests.probeArchiveSha256;
  const server = await serveFiles(routes, 0, {blobScripts:true, transform:trial?.transform ?? delivery?.transform});
  const emit = event => console.log(JSON.stringify(event));
  const diagnostic = {stage:'launch', events:[]};
  let browser, timer;
  try {
    browser = await chromium.launch(chromiumOptions());
    emit({event:'start', version, manifestSha256, browser:browser.version(), seconds:config.seconds,
      segmentSeconds:config.segmentSeconds,
      ...(trial && {functionBytes:config.functionBytes, regionAdapterSha256:trial.sha256, ...trial.digests}),
      ...(config.audioDelivery && {audioDelivery:config.audioDelivery}),
      ...(delivery && {probeArchiveSha256:delivery.probeArchiveSha256}),
      ...(config.split && {split:true}),
      ...(config.dispatchProfile && {dispatchProfile:true}),
      ...(study && {splitPolicy:study.mode}),
      ...(study?.plan && {planSha256:planDigest(study.plan)}),
      ...(config.cpuThread !== undefined && {cpuThreadRequested:config.cpuThread}),
      ...(config.gpuSpinUs !== undefined && {gpuSpinUsRequested:config.gpuSpinUs}),
      ...(config.syncOnIdle !== undefined && {syncOnIdleRequested:config.syncOnIdle}),
      ...(config.paceTranslation && {translationPacingRequested:true}),
      ...(config.startupAudio && {startupAudio:true}),
      ...(config.display && {display:true}),
      ...(config.restoreProfile && {restoreProfile:true}),
      ...(config.restoreRegions !== undefined && {restoreRegions:config.restoreRegions}),
      ...(config.audioTrace && {audioTrace:config.audioTrace})});
    const extraSeconds = prefixSeconds(config.audioTrace) * (config.seconds / config.segmentSeconds);
    // Page timers cannot interrupt a stuck synchronous Wasm call.
    diagnostic.stage = 'boot';
    await Promise.race([run(browser, server.url, config, emit, diagnostic), new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error('Endurance deadline exceeded')), (config.seconds + extraSeconds + 360) * 1000);
    })]);
    if (config.study?.mode === 'record' && !process.exitCode) savePlan(config.study.record, config.recorded);
  } catch (error) {
    // The worker exception may arrive after a fence has thrown "unwind".
    // Let pending events through before closing. Never poll or retry the guest.
    await new Promise(resolve => setTimeout(resolve, 500));
    emit({event:'failure', ...diagnostic, error:failureSignal(error)});
    throw error;
  } finally {
    clearTimeout(timer);
    await browser?.close();
    server.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
