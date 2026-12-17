// SPDX-License-Identifier: GPL-2.0-or-later
import {createHash} from 'node:crypto';
import {lstatSync, readFileSync, statSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {serveFiles} from '../scripts/serve.mjs';
import {chromiumOptions, requireHardware} from './chromium.mjs';
import {observeAudioSchedule, audioCoverage} from './audio-schedule.mjs';
import {restoreGame, startGameplay} from './endurance-session.mjs';
import {observeDisplay} from './endurance-display.mjs';

const core = 'data/cores/dolphin-thread-wasm.data';
function toggle(name, value = '0') {
  if (value !== '0' && value !== '1') throw Error(name + ' must be 0 or 1');
  return value === '1';
}

export function options({GAMECUBE_DISC:disc, GAMECUBE_STATE:save, ENDURANCE_BUNDLE:bundle,
  ENDURANCE_DISPLAY:display, ENDURANCE_AUDIO_TRACE:audioTrace,
  ENDURANCE_SECONDS:duration = '1800', ENDURANCE_SEGMENT_SECONDS:segment = duration}) {
  if (!bundle || !save || !/\.(iso|gcm|rvz)$/i.test(disc ?? ''))
    throw Error('Set ENDURANCE_BUNDLE, GAMECUBE_DISC (ISO/GCM/RVZ) and GAMECUBE_STATE (raw save)');
  const seconds = Number(duration);
  if (!Number.isInteger(seconds) || seconds < 30 || seconds > 86400 || seconds % 30)
    throw Error('ENDURANCE_SECONDS must be a multiple of 30 between 30 and 86400');
  const segmentSeconds = Number(segment);
  if (!Number.isInteger(segmentSeconds) || segmentSeconds < 30 || segmentSeconds % 30 || seconds % segmentSeconds)
    throw Error('ENDURANCE_SEGMENT_SECONDS must divide ENDURANCE_SECONDS in multiples of 30');
  return {disc, save, bundle, seconds, segmentSeconds, display:toggle('ENDURANCE_DISPLAY', display),
    audioTrace:toggle('ENDURANCE_AUDIO_TRACE', audioTrace)};
}

// Only public bundle files and the normal demo entry point go on loopback.
// File inputs in a fresh browser context carry the disc and save.
export function release(directory) {
  const root = resolve(directory);
  if (!lstatSync(root).isDirectory()) throw Error('Expected a release directory');
  function regularFile(name) {
    let path = root;
    const parts = name.split('/');
    for (const [i, part] of parts.entries()) {
      path = join(path, part);
      const stat = lstatSync(path);
      const expected = i === parts.length - 1 ? stat.isFile() : stat.isDirectory();
      if (!expected) throw Error('Expected a regular release file without symlinks');
    }
    return path;
  }
  const manifest = readFileSync(regularFile('manifest.json'));
  const {version, files} = JSON.parse(manifest);
  if (version !== '4.2.3-3' || !files?.[core]) throw Error('Expected optimized EmulatorJS 4.2.3-3');
  const routes = new Map([['/', 'emulatorjs/index.html'], ['/player.js', 'emulatorjs/player.js']]);
  for (const [name, hash] of Object.entries(files)) {
    const metadata = /^(?:sources\.json|licenses\/[a-z0-9-]+\.txt)$/.test(name);
    const asset = /^(?:disc\.js|data\/(?:[\w.-]+\/)*[\w.-]+\.(?:js|css|json|data|wasm))$/.test(name);
    if (!(asset || metadata) || name.split('/').some(part => part === '.' || part === '..'))
      throw Error('Invalid bundle route');
    const path = regularFile(name);
    if (createHash('sha256').update(readFileSync(path)).digest('hex') !== hash)
      throw Error('Bundle checksum mismatch');
    if (!metadata) routes.set('/' + name, path);
  }
  if (!Object.hasOwn(files, 'sources.json') ||
      !Object.keys(files).some(name => name.startsWith('licenses/')))
    throw Error('Missing release provenance or license notices');
  return {routes, version, manifestSha256:createHash('sha256').update(manifest).digest('hex')};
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
    'dolphin libretro:', 'continuity lost', 'timeout'].find(t => lower.includes(t));
  const frames = [];
  for (const [, module, fn, offset] of text.matchAll(/(?:wasm:\/\/wasm\/([\da-f]+):)?wasm-function\[(\d+)\]:(0x[\da-f]+)/gi)) {
    frames.push({module, fn:Number(fn), offset});
    if (frames.length === 10) break;
  }
  return {operation, kind:kind ?? 'other', frames};
}

export function observeFailures(page, events) {
  const record = (source, detail) => {
    if (events.length < 8) events.push({source, ...failureSignal(detail)});
  };
  // Playwright delivers worker exceptions as page errors. The Emscripten
  // error handler also reports a worker crash through printErr.
  page.on('pageerror', error => record('pageerror', error));
  page.on('crash', () => record('renderer', 'crash'));
  page.on('console', msg => {
    const text = msg.text();
    if (/worker sent an error!|Dolphin Libretro:|block not installed|Aborted\(|Failed to start game/.test(text))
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
  observeFailures(page, diagnostic.events);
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
  const audioTrace = config.audioTrace ? await import('./audio-restore.mjs') : undefined;
  if (config.display) await page.addInitScript({
    content:'window.EJS_dolphinDiagnostics = true; window.enduranceDisplay = ' + observeDisplay.toString()
  });
  await page.goto(url);
  await page.selectOption('#renderer', 'webgpu-worker');
  await page.locator('footer input[type=file]').setInputFiles(config.disc);
  await page.waitForFunction(() => /^(Running|Startup failed)/.test(document.querySelector('output').textContent),
    null, {timeout:90000});
  if (await page.locator('output').textContent() !== 'Running') throw Error('Worker startup failed');
  emit({event:'booted'});
  diagnostic.stage = 'compiler';
  await page.waitForFunction(() => {
    const state = window.EJS_emulator?.Module?.dolphinRegions?.()?.state;
    return (state && state !== 'preparing') || window.EJS_emulator?.failedToStart;
  }, null, {timeout:180000, polling:500});
  const playback = (seconds, report, segment) => {
    diagnostic.segment = segment;
    return playFromSave({page, config, diagnostic, memory, verify, audioTrace}, seconds, report);
  };
  if (!await measurePlayback(config, playback, emit)) process.exitCode = 1;
}

async function playFromSave({page, config, diagnostic, memory, verify, audioTrace}, seconds, emit) {
  verify();
  diagnostic.stage = 'restore';
  delete diagnostic.index;
  await page.evaluate(() => {
    if (window.EJS_emulator?.Module?.dolphinRegions?.()?.state !== 'ready')
      throw Error('Compiler preparation failed');
    document.body.append(Object.assign(document.createElement('input'), {type:'file', hidden:true, id:'save'}));
  });
  await page.locator('#save').setInputFiles(config.save);
  if (audioTrace) await audioTrace.observeAudioRestore(page);
  await page.evaluate(restoreGame, config.display);
  verify();
  diagnostic.stage = 'baseline';
  const initial = await page.evaluate(startGameplay, seconds / 30);
  emit({event:'restored', ...initial, memory:{...initial.memory, ...await memory()}});
  const windows = [];
  for (let i = 0; i < seconds / 30; ++i) {
    verify();
    diagnostic.stage = 'playback';
    diagnostic.index = i + 1;
    const {trace, ...row} = await page.evaluate(index => window.enduranceWindow(index), i);
    if (audioTrace && i === 0) row.audio.restore = audioTrace.audioRestoreReport(trace, row.audio);
    else if (trace !== undefined) throw Error('Unexpected restore audio trace');
    diagnostic.stage = 'memory';
    Object.assign(row.memory, await memory());
    verify();
    windows.push(row);
    emit({event:'window', index:i + 1, ...row});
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
  const server = await serveFiles(routes, 0, {blobScripts:true});
  const emit = event => console.log(JSON.stringify(event));
  const diagnostic = {stage:'launch', events:[]};
  let browser, timer;
  try {
    browser = await chromium.launch(chromiumOptions());
    emit({event:'start', version, manifestSha256, browser:browser.version(), seconds:config.seconds,
      segmentSeconds:config.segmentSeconds, ...(config.display && {display:true}),
      ...(config.audioTrace && {audioTrace:true})});
    // Page timers cannot interrupt a stuck synchronous Wasm call.
    diagnostic.stage = 'boot';
    await Promise.race([run(browser, server.url, config, emit, diagnostic), new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error('Endurance deadline exceeded')), (config.seconds + 360) * 1000);
    })]);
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
