// Private, local startup survey. Output identifies discs by sorted position only.
import {readdirSync, statSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {chromium} from 'playwright';
import {serveEmulatorJS} from '../scripts/serve-emulatorjs.mjs';
import {chromiumOptions, requireHardware} from './chromium.mjs';
import {observeDiscWrite} from './observe-disc.mjs';

export function discList(directory) {
  return readdirSync(directory, {withFileTypes:true})
    .filter(entry => entry.isFile() && /\.(rvz|iso|gcm)$/i.test(entry.name))
    .map(entry => join(directory, entry.name)).sort();
}

export function verdict(sample) {
  if (!sample.active) return 'stopped';
  if (!(sample.fields > 0 && sample.guestSeconds > 0 && sample.progress)) return 'stalled';
  if (sample.skipped !== 0 || sample.missing !== 0 || sample.readbacks !== 0) return 'renderer-error';
  if (!sample.draws || !sample.frames || !sample.visible) return 'no-picture';
  return sample.images >= 2 ? 'changing' : 'static';
}

function observeAudio() {
  window.audible = false;
  const start = AudioBufferSourceNode.prototype.start;
  AudioBufferSourceNode.prototype.start = function(...args) {
    if (!window.audible && this.buffer) {
      for (let c = 0; c < this.buffer.numberOfChannels; c++) {
        if (this.buffer.getChannelData(c).some(s => Math.abs(s) > 0.00001)) window.audible = true;
      }
    }
    return start.apply(this, args);
  };
}

// This routine runs in Chromium. No title-specific intro or menu is assumed.
export async function observeOpening(seconds) {
  const e = window.EJS_emulator;
  const {Module:c, gameManager:m} = e;
  const gpu = c.presentation.stats;
  const ticks = () => {
    if (!c._DolphinWeb_SyncField()) return NaN;
    return (c._GetCoreTicksHigh() >>> 0) * 2**32 + (c._GetCoreTicksLow() >>> 0);
  };
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  const context = new OffscreenCanvas(96, 72).getContext('2d', {willReadFrequently:true});
  const images = new Set();
  const startTicks = ticks(), first = m.getFrameNum();
  const start = performance.now();
  let halfway = first;
  while (performance.now() - start < seconds * 1000 && gpu.active) {
    await wait(250);
    if (performance.now() - start <= seconds * 500) halfway = m.getFrameNum();
    context.drawImage(e.canvas, 0, 0, 96, 72);
    const rgba = context.getImageData(0, 0, 96, 72).data;
    let low = 765, high = 0, hash = 0;
    for (let i = 0; i < rgba.length; i += 4) {
      const light = rgba[i] + rgba[i + 1] + rgba[i + 2];
      low = Math.min(low, light);
      high = Math.max(high, light);
      hash = Math.imul(hash ^ light, 16777619);
    }
    if (high - low > 30) images.add(hash);
  }
  const last = m.getFrameNum();
  const guestSeconds = (ticks() - startTicks) / 486000000;
  return {active:gpu.active && e.started, fields:last - first, progress:last > halfway,
    guestSeconds:Math.round(guestSeconds * 100) / 100, visible:images.size > 0, images:images.size,
    audible:window.audible, frames:gpu.frames, draws:gpu.draws, skipped:gpu.skipDraw,
    missing:gpu.missPipe + gpu.missBg, readbacks:gpu.readbacks};
}

export async function runDisc(url, file, inspect, timeoutMs) {
  const browser = await chromium.launch(chromiumOptions());
  let timer, problem, phase = 'hardware';
  const track = code => { problem ??= code; };
  async function trial() {
    await requireHardware(browser, true);
    phase = 'player';
    const ctx = await browser.newContext({serviceWorkers:'block', viewport:{width:1024, height:800}});
    await ctx.route('**/*', route => {
      const req = route.request();
      if (req.url().startsWith(url) && ['GET','HEAD'].includes(req.method())) return route.continue();
      track('external-request');
      return route.abort();
    });
    const page = await ctx.newPage();
    page.on('crash', () => track('crash'));
    page.on('pageerror', () => track('page-error'));
    page.on('response', res => { if (res.status() >= 400) track('http-error'); });
    page.on('console', msg => {
      if (/Dolphin Libretro:|block not installed|Aborted\(/.test(msg.text())) track('core-error');
    });
    await page.addInitScript(() => { window.EJS_dolphinDiagnostics = true; });
    await page.addInitScript(observeDiscWrite);
    await page.addInitScript(observeAudio);
    await page.goto(url);
    await page.selectOption('#renderer', 'webgpu');
    phase = 'load';
    const start = performance.now();
    await page.locator('footer input[type=file]').setInputFiles(file);
    await page.waitForFunction(() => !/^(Ready|Loading)/.test(document.querySelector('output').textContent),
      null, {timeout:30000});
    const bootMs = Math.round(performance.now() - start);
    const loaded = await page.evaluate(() => {
      const e = window.EJS_emulator;
      const gpu = e?.Module?.presentation?.stats;
      return e?.started && e.getCore() === 'dolphin' && gpu?.active && gpu.direct && window.discWrite;
    });
    if (!loaded) return {status:'boot-failed'};
    if (!loaded.shared || loaded.bytes !== statSync(file).size) return {status:'disc-write'};
    phase = 'observation';
    const detail = await inspect(page);
    return {bootMs, ...detail};
  }
  try {
    const timeout = new Promise(resolve => {
      timer = setTimeout(() => resolve({status:'timeout'}), timeoutMs);
    });
    const result = await Promise.race([trial(), timeout]);
    if (problem) result.status = problem;
    return result;
  } catch (error) {
    return {status:problem || (error.name === 'TimeoutError' ? 'timeout' : phase + '-error')};
  } finally {
    clearTimeout(timer);
    await browser.close();
  }
}

export async function survey(directory, indices, seconds, inspect = async page => {
  const sample = await page.evaluate(observeOpening, seconds);
  return {status:verdict(sample), ...sample};
}) {
  if (!directory) throw Error('Set GAMECUBE_DIR to a local directory of GameCube discs');
  if (!Number.isInteger(seconds) || seconds < 2 || seconds > 600) throw Error('Expected 2–600 seconds');
  const files = discList(directory);
  const positions = indices.length ? indices : files.map((_, i) => i + 1);
  if (!positions.length || positions.some(n => !Number.isInteger(n) || n < 1 || n > files.length))
    throw Error('No matching GameCube disc positions');
  const server = await serveEmulatorJS();
  try {
    let passed = true;
    for (const index of positions) {
      const result = await runDisc(server.url, files[index - 1], inspect, (seconds + 45) * 1000);
      console.log(JSON.stringify({index, ...result}));
      if (!['changing', 'static'].includes(result.status)) passed = false;
    }
    return passed;
  } finally {
    server.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const ok = await survey(process.env.GAMECUBE_DIR, process.argv.slice(2).map(Number),
    Number(process.env.OBSERVE_SECONDS ?? 8));
  if (!ok) process.exitCode = 1;
}
