// SPDX-License-Identifier: GPL-2.0-or-later
import {createHash} from 'node:crypto';
import {lstatSync, readFileSync, statSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {serveFiles} from '../scripts/serve.mjs';
import {chromiumOptions, requireHardware} from './chromium.mjs';
import {observeAudioSchedule, audioCoverage} from './audio-schedule.mjs';
import {restoreGame, startGameplay} from './endurance-session.mjs';

const core = 'data/cores/dolphin-thread-wasm.data';
export function options({GAMECUBE_DISC:disc, GAMECUBE_STATE:save, ENDURANCE_BUNDLE:bundle,
  ENDURANCE_SECONDS:duration = '1800'}) {
  if (!bundle || !save || !/\.(iso|gcm|rvz)$/i.test(disc ?? ''))
    throw Error('Set ENDURANCE_BUNDLE, GAMECUBE_DISC (ISO/GCM/RVZ) and GAMECUBE_STATE (raw save)');
  const seconds = Number(duration);
  if (!Number.isInteger(seconds) || seconds < 30 || seconds > 86400 || seconds % 30)
    throw Error('ENDURANCE_SECONDS must be a multiple of 30 between 30 and 86400');
  return {disc, save, bundle, seconds};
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
  if (version !== '4.2.3-2' || !files?.[core]) throw Error('Expected optimized EmulatorJS 4.2.3-2');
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

async function run(browser, url, {disc, save, seconds}, emit) {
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
  page.on('pageerror', () => error = 'Uncaught page error');
  page.on('response', res => {
    if (res.status() >= 400) error = 'HTTP ' + res.status();
    if (res.url() === url + core && res.status() === 200) ++archives;
  });
  page.on('console', msg => {
    if (/Dolphin Libretro:|block not installed|Aborted\(|Failed to start game/.test(msg.text()))
      error = 'Core reported a failure';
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
  // Reduce in the page so CDP never retains or transfers a run's audio trace.
  await page.addInitScript({content:'window.enduranceCoverage = ' + audioCoverage.toString()});
  await page.goto(url);
  await page.selectOption('#renderer', 'webgpu-worker');
  await page.locator('footer input[type=file]').setInputFiles(disc);
  await page.waitForFunction(() => /^(Running|Startup failed)/.test(document.querySelector('output').textContent),
    null, {timeout:90000});
  if (await page.locator('output').textContent() !== 'Running') throw Error('Worker startup failed');
  emit({event:'booted'});
  await page.waitForFunction(() => {
    const state = window.EJS_emulator?.Module?.dolphinRegions?.()?.state;
    return (state && state !== 'preparing') || window.EJS_emulator?.failedToStart;
  }, null, {timeout:180000, polling:500});
  if (error || archives !== 1) throw Error(error ?? 'Expected one regular archive');
  await page.evaluate(() => {
    if (window.EJS_emulator?.Module?.dolphinRegions?.()?.state !== 'ready')
      throw Error('Compiler preparation failed');
    document.body.append(Object.assign(document.createElement('input'), {type:'file', hidden:true, id:'save'}));
  });
  await page.locator('#save').setInputFiles(save);
  await page.evaluate(restoreGame);
  const initial = await page.evaluate(startGameplay, seconds / 30);
  emit({event:'restored', ...initial, memory:{...initial.memory, ...await memory()}});
  const windows = [];
  for (let i = 0; i < seconds / 30; ++i) {
    const row = await page.evaluate(index => window.enduranceWindow(index), i);
    Object.assign(row.memory, await memory());
    if (error || archives !== 1) throw Error(error ?? 'Archive reloaded');
    windows.push(row);
    emit({event:'window', index:i + 1, ...row});
  }
  const summary = summarize(windows);
  emit({event:'summary', ...summary});
  if (summary.failures.length || summary.seconds < seconds) process.exitCode = 1;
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
  let browser, timer;
  try {
    browser = await chromium.launch(chromiumOptions());
    emit({event:'start', version, manifestSha256, browser:browser.version(), seconds:config.seconds});
    // Page timers cannot interrupt a stuck synchronous Wasm call.
    await Promise.race([run(browser, server.url, config, emit), new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error('Endurance deadline exceeded')), (config.seconds + 360) * 1000);
    })]);
  } finally {
    clearTimeout(timer);
    await browser?.close();
    server.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
