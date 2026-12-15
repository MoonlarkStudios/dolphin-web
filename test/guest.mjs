import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';

// Only installed on a fresh, loopback-only Playwright context. Neither demo
// server serves the instrumented binaries or accepts request paths as files.
export function guestAssets(linked) {
  const dir = 'emulatorjs-build/guest/';
  return loadGuestAssets(linked, name => readFileSync(dir + name));
}

export function loadGuestAssets(linked, read) {
  const digests = JSON.parse(read('digests.json'));
  const assets = new Map();
  function stage(prefix, name, contentType) {
    const body = read(name);
    if (createHash('sha256').update(body).digest('hex') !== digests[name])
      throw Error('Guest profile build mismatch for ' + name);
    // The standalone JS entry is also the pthread worker's main script.
    // Match the demo server's isolation policy on that worker response.
    assets.set(prefix + name, {body, contentType, headers:{
      'Cross-Origin-Embedder-Policy':'require-corp',
      'Cross-Origin-Opener-Policy':'same-origin', 'Cache-Control':'no-store'
    }});
  }
  if (linked) {
    stage('/data/cores/', 'dolphin-thread-wasm.data', 'application/octet-stream');
  } else {
    const prefix = '/player/cores/dolphin/';
    stage(prefix, 'dolphin-core-upstream.js', 'text/javascript');
    stage(prefix, 'dolphin-core-upstream.wasm', 'application/wasm');
    assets.set(prefix + 'core.lock.json', {json:{schemaVersion:1, sha256:digests['dolphin-core-upstream.wasm']}});
  }
  return assets;
}

export const guestControls = new Map([['zero-mask', 1], ['scalar', 2], ['legacy', 3]]);

export function guestMetrics({samples, fields, warmup, polls, hash, fieldP95Ms, headroom, mask, fused}, control = 0) {
  if (mask !== (control & 1 ? 0 : 0x8270000) || ![0, 1].includes(fused) || ((control & 2) && fused))
    throw Error('Guest JIT configuration mismatch');
  if (fields !== 1440 || warmup !== 300 || samples?.length !== 7 || headroom !== 1 ||
      !Number.isSafeInteger(polls) || polls < 1 || !Number.isInteger(hash) || (hash >>> 0) !== hash ||
      !Number.isFinite(fieldP95Ms) || fieldP95Ms <= 0)
    throw Error('Incomplete guest profile');
  const periods = samples.slice(1).map((s, i) => {
    const prior = samples[i];
    const delta = name => {
      const n = s[name] - prior[name];
      if (!Number.isFinite(n) || n < 0) throw Error('Invalid guest counter ' + name);
      return n;
    };
    for (const sample of [prior, s]) {
      for (const key of ['blocks', 'compiles']) {
        if ((sample[key] >>> 0) !== sample[key]) throw Error('Invalid guest counter ' + key);
      }
    }
    const wallMs = delta('wall'), ticks = delta('ticks');
    const blocks = (s.blocks - prior.blocks) >>> 0;
    if (!wallMs || !ticks || !blocks) throw Error('Missing CPU progress');
    return {wallMs, ticks, blocks, compiles:(s.compiles - prior.compiles) >>> 0,
      compileMs:delta('compile') / 1000, sleepMs:delta('sleep') / 1000,
      gpuWaitMs:delta('gpuWait') / 1000, gpuWaits:delta('gpuWaits'), discWaitMs:delta('discWait') / 1000};
  });
  const totals = Object.fromEntries(Object.keys(periods[0]).map(key =>
    [key, periods.reduce((sum, row) => sum + row[key], 0)]));
  const seconds = totals.wallMs / 1000;
  const guestSeconds = totals.ticks / 486000000;
  return {seconds, speedPercent:guestSeconds * 100 / seconds,
    guest:{fields, warmup, polls, hash, mask, fused, fieldP95Ms, guestSeconds, ...totals, periods}};
}

export function compareGuest(first, next) {
  if (first.hash !== next.hash || first.polls !== next.polls ||
      first.fields !== next.fields || first.warmup !== next.warmup)
    throw Error('Guest controller replay mismatch');
  // CoreTiming includes event lateness. Allow 1/100 of one NTSC field
  // (about 167 us) at each sample boundary.
  if (first.periods.some((p, i) => Math.abs(p.ticks - next.periods[i].ticks) > 81000))
    throw Error('Guest clock mismatch');
  if (first.fused !== next.fused) throw Error('Different fused arithmetic capability');
}

export async function measureGuest(page, result, control) {
  await page.evaluate(() => {
    if (!window.scene.audioRunning()) throw Error('Audio is suspended');
    window.probe = window.scene.startProfile();
  });
  const metrics = guestMetrics(JSON.parse(await result), control);
  const profile = await page.evaluate(() => {
    if (!window.scene.audioRunning()) throw Error('Audio is suspended');
    return window.probe.stop();
  });
  // The browser probe surrounds the native window. Its counters include
  // warmup and IPC latency, so never use them to calculate guest rates.
  return {...metrics, profile:{captureVideo:false, includesWarmup:true, ...profile}};
}
