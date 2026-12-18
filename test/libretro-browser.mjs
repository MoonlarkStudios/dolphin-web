import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import { serveLibretro } from '../scripts/serve-libretro.mjs';

const disc = process.env.GAMECUBE_DISC;
const frames = Number(process.env.FRAMES ?? 360);
if (!Number.isInteger(frames) || frames < 2) throw Error('Expected at least two frames');
const pacing = process.env.LIBRETRO_PACING ?? 'unlimited';
if (!['demo', 'unlimited', 'sync-idle'].includes(pacing))
  throw Error('Expected LIBRETRO_PACING=demo, unlimited or sync-idle');
const server = await serveLibretro(0, true);
let browser;
try {
  browser = await chromium.launch({ channel: 'chromium', chromiumSandbox: true,
    args: ['--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
  const context = await browser.newContext({ serviceWorkers: 'block' });
  let blocked = 0;
  await context.route('**/*', route => {
    if (route.request().url().startsWith(server.url) && ['GET','HEAD'].includes(route.request().method()))
      return route.continue();
    ++blocked;
    return route.abort();
  });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', msg => {
    if (msg.text().startsWith('Dolphin Libretro:')) console.warn(msg.text());
  });
  await page.goto(server.url);
  // The probe gets the File directly, without starting the interactive demo.
  if (disc) {
    await page.evaluate(() => {
      const input = document.createElement('input');
      input.type = 'file';
      input.id = 'probe-file';
      document.body.append(input);
    });
    await page.locator('#probe-file').setInputFiles(disc);
  }
  const stats = await page.evaluate(async ({frames, pacing}) => {
    if (!crossOriginIsolated) throw Error('Missing isolation');
    const worker = new Worker('/probe.js', { type: 'module' });
    try {
      return await new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(Error('Worker timed out')), 150000);
        worker.onerror = e => reject(Error(e.message));
        worker.onmessage = ({data}) => {
          clearTimeout(timeout);
          if (data.error) reject(Error(data.error));
          else resolve(data);
        };
        worker.postMessage({file:document.querySelector('#probe-file')?.files[0], frames, pacing});
      });
    } finally { worker.terminate(); }
  }, {frames, pacing});
  console.log(stats);
  if (disc) {
    assert.equal(stats.pacing, pacing);
    if (pacing === 'demo') assert.ok(stats.seconds >= (frames - 1) / stats.fps, 'Unpaced demo replay');
    assert.equal(stats.frames, frames + 10);
    assert.equal(stats.polls, stats.frames);
    assert.equal(stats.video, stats.frames);
    assert.equal(stats.inputs, 16 * (stats.frames + 1));
    assert.ok(stats.unique > 2, 'Expected changing video');
    assert.ok(stats.nonSilent > 0, 'Expected real game audio');
    assert.equal(stats.samples, Math.floor((stats.frames - 1) * 48000 / stats.fps) + stats.reloadedSamples);
    await page.locator('input:not(#probe-file)').setInputFiles(disc);
    const waitStatus = text => page.waitForFunction(value => document.querySelector('output').textContent === value, text);
    await waitStatus('Running');
    await page.click('#audio');
    await page.waitForFunction(() => document.querySelector('#audio').textContent === 'Mute');
    await page.keyboard.press('Enter');
    await page.click('#pause');
    await waitStatus('Paused');
    await page.click('#pause');
    await waitStatus('Running');
    await page.click('#reset');
    await page.click('#stop');
    await waitStatus('Stopped');
    assert.equal(await page.locator('canvas').count(), 0);
    console.log('Interactive demo controls and teardown passed');
  } else {
    assert.equal(stats.invalidDiscRejected, true);
    console.log('Skipped game checks. Set GAMECUBE_DISC to a local GameCube ISO, GCM or RVZ.');
  }
  assert.equal(blocked, 0);
  assert.deepEqual(errors, []);
} finally {
  await browser?.close();
  server.close();
}
