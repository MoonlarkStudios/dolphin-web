import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import { serve } from '../scripts/serve.mjs';

const direct = process.argv.includes('--direct');
const regions = process.argv.includes('--regions');
const server = await serve(0, {direct, regions});
const flags = ['--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'];
if (process.env.DOLPHIN_LINUX_GPU) {
  flags.push('--enable-gpu', '--enable-unsafe-webgpu', '--ignore-gpu-blocklist',
    '--disable-features=Vulkan', '--use-angle=vulkan', '--disable-vulkan-surface');
}
let browser;
try {
  browser = await chromium.launch({ channel: 'chromium', chromiumSandbox: true, args: flags });
  const ctx = await browser.newContext({ serviceWorkers: 'block' });
  const errors = [], blocked = [];
  if (process.env.DOLPHIN_LINUX_GPU) {
    const { gpu } = await (await browser.newBrowserCDPSession()).send('SystemInfo.getInfo');
    assert.equal(gpu.featureStatus.gpu_compositing, 'enabled');
    assert.equal(gpu.featureStatus.webgpu, 'enabled');
  }
  await ctx.route('**/*', route => {
    if (route.request().url().startsWith(server.url) && ['GET','HEAD'].includes(route.request().method())) return route.continue();
    blocked.push(route.request().method());
    return route.abort();
  });
  const page = await ctx.newPage();
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => { if (m.type() === 'error') console.error(m.text().slice(0, 180)); });
  await page.goto(server.url);
  await page.evaluate(async () => {
    const { openGameCube } = await import('/player/index.js');
    const holder = document.getElementById('view');
    const disc = new File([new Uint8Array(128)], 'bad.iso');
    try { await openGameCube(holder, disc); throw Error('Accepted invalid disc'); }
    catch (e) { if (!e.message.includes('Expected a GameCube')) throw e; }
    if (!crossOriginIsolated || holder.children.length) throw Error('Invalid initial environment');
    const frame = document.createElement('iframe');
    const ready = new Promise(resolve => { frame.onload = resolve; });
    frame.src = '/player/frame.html';
    holder.append(frame);
    await ready;
    if (!frame.contentWindow.bootDolphin) throw Error('Could not import the pinned host');
    frame.remove();
  });
  await page.addInitScript(() => {
    if (window !== window.top && parent.document.body.hasAttribute('data-disable-gpu')) {
      Object.defineProperty(navigator, 'gpu', { value: undefined });
    }
  });
  await page.evaluate(async () => {
    document.body.setAttribute('data-disable-gpu', '');
    const { openGameCube } = await import('/player/index.js');
    const header = new Uint8Array(128);
    new DataView(header.buffer).setUint32(28, 0xc2339f3d);
    const holder = document.getElementById('view');
    try {
      await openGameCube(holder, new File([header], 'test.gcm'));
      throw Error('Silent renderer switch');
    } catch (e) {
      if (!e.message.includes('Requested renderer unavailable')) throw e;
    } finally { document.body.removeAttribute('data-disable-gpu'); }
    if (holder.childElementCount) throw Error('Renderer rejection leaked a frame');
  });
  console.log('Runtime modules, isolation, missing GPU and invalid disc checks passed');
  if (process.env.GAMECUBE_DISC) {
    const renderer = process.env.RENDERER || 'webgpu';
    await page.selectOption('#renderer', renderer);
    await page.selectOption('#storage', 'browser');
    const launch = async () => {
      await page.locator('#file').setInputFiles(process.env.GAMECUBE_DISC);
      await page.waitForFunction(() => !document.getElementById('pause').disabled ||
        !document.getElementById('open').disabled, null, { timeout: 65000 });
      assert.equal(await page.textContent('#status'), 'Running · ' + renderer);
      await page.waitForFunction(() => /[1-9][0-9.]* game images/.test(document.getElementById('metrics').textContent));
    };
    const action = async (button, expected) => {
      await page.click('#' + button);
      await page.waitForFunction(() => !document.getElementById('pause').disabled, null, { timeout: 75000 });
      assert.equal(await page.textContent('#status'), expected);
    };
    const stop = async () => {
      await page.click('#stop');
      await page.waitForSelector('#open:enabled');
      assert.equal(await page.textContent('#status'), 'Stopped');
      assert.equal(await page.locator('iframe').count(), 0);
    };
    await launch();
    await page.click('#audio');
    await page.waitForFunction(() => document.getElementById('audio').textContent === 'Mute');
    await page.waitForTimeout(6000);
    await page.keyboard.press('Enter', {delay: 160});
    await page.waitForTimeout(1500);
    await page.keyboard.press('x', {delay: 160});
    console.log('Booted', renderer, await page.textContent('#metrics'));
    await action('pause', 'Paused');
    await action('pause', 'Running');
    await action('save', 'Saved in browser');
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      action('export', 'State download requested')
    ]);
    try {
      assert.equal(download.suggestedFilename(), 'dolphin.sav');
      assert.equal(await download.failure(), null);
      const stream = await download.createReadStream();
      let length = 0;
      for await (const chunk of stream) length += chunk.length;
      assert.ok(length > 28 && length <= 64 * 1024 * 1024 - 28);
    } finally {
      await download.delete();
    }
    await stop();
    assert.ok(await page.isDisabled('#export'));
    await launch();
    await action('load', 'Loaded slot 1');
    await page.waitForTimeout(1200);
    await stop();
    console.log('Input, unmute, pause, resume, persistent slot, reopen and stop passed');

    // Drive the package directly, independent of the demo controls.
    const input = await page.evaluateHandle(() => {
      const input = document.createElement('input');
      input.type = 'file';
      document.body.append(input);
      return input;
    });
    await input.asElement().setInputFiles(process.env.GAMECUBE_DISC);
    const proof = await page.evaluate(async ([input, renderer, direct, regions]) => {
      const { openGameCube } = await import('/player/index.js');
      const container = document.getElementById('view');
      const file = input.files[0];
      const abort = new AbortController();
      const opening = openGameCube(container, file, { renderer, signal: abort.signal });
      const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
      const deadline = performance.now() + 4000;
      while (!container.childElementCount && performance.now() < deadline) await wait(5);
      abort.abort();
      await opening.then(() => { throw Error('abort ignored'); }, e => {
        if (e.name !== 'AbortError') throw e;
      });
      if (container.childElementCount) throw Error('startup cancellation leaked a frame');
      const game = await openGameCube(container, file, { renderer });
      try {
        await openGameCube(container, file, { renderer }).then(() => { throw Error('duplicate mount'); }, e => {
          if (!e.message.includes('unused container')) throw e;
        });
        await wait(2500);
        if (regions) {
          const deadline = performance.now() + 180000;
          while (game.metrics().regions?.state === 'preparing' && performance.now() < deadline)
            await wait(100);
          const report = game.metrics().regions;
          if (/\.rvz$/i.test(file.name)) {
            if (report?.state !== 'fallback' || report.modules)
              throw Error('Expected the ordinary block compiler for compressed input');
          } else if (report?.state !== 'ready' || !report.modules || report.invalid || report.stale) {
            throw Error('Expected a supported raw disc and a complete region submission');
          }
        } else if (game.metrics().regions !== undefined) {
          throw Error('Unexpected region preparation in the standard player');
        }
        const submitted = game.metrics().regions?.modules;
        game.setPad(1, { buttons: ['A'] });
        game.setPad(1, null);
        const before = game.metrics().ticks;
        const bytes = await game.exportState();
        const length = bytes.byteLength;
        await wait(900);
        const later = game.metrics().ticks;
        await game.importState(bytes);
        await wait(200);
        const restored = game.metrics().ticks;
        await game.pause();
        if (direct) {
          const bad = bytes.slice(0);
          new Uint8Array(bad)[0] ^= 1;
          await game.importState(bad).then(() => { throw Error('Accepted another game'); },
            e => { if (!e.message.includes('belongs to game')) throw e; });
          await game.importState(bytes);
          if (game.state !== 'paused' || game.metrics().speedPercent !== 0 || game.metrics().ticks >= restored)
            throw Error('Paused import failed to replace the timeline');
        }
        await wait(250);
        const paused = game.metrics().ticks;
        await wait(300);
        const still = game.metrics().ticks;
        await game.resume();
        await wait(350);
        if (game.metrics().regions?.modules !== submitted)
          throw Error('Restore reset the region submission count');
        const resumed = game.metrics().ticks;
        return { renderer: game.renderer, length, preserved: bytes.byteLength === length,
          rewound: before < later && restored < later, pause: paused === still && resumed > still,
          stored: await game.flush(), muted: !game.metrics().audioRunning };
      } finally { await game.close(); }
    }, [input, renderer, direct, regions]);
    console.log('Direct session', proof);
    assert.ok(proof.length > 0 && proof.preserved && proof.rewound && proof.pause && proof.muted);
    assert.equal(proof.stored, false);
    assert.equal(proof.renderer, renderer);
    assert.equal(await page.locator('iframe').count(), 0);
  } else {
    console.log('Real game checks skipped. Set GAMECUBE_DISC to a local GameCube disc.');
  }
  assert.deepEqual(errors, []);
  assert.deepEqual(blocked, []);
} finally {
  await browser?.close();
  server.close();
}
