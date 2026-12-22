import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {guestThreads} from './guest-trace.mjs';
import {pictureIntervals} from './guest-pictures.mjs';
import {summarizeVi} from './guest-vi.mjs';
import {summarizeDeadline} from './guest-deadline.mjs';
import {summarizeXfb} from './guest-xfb.mjs';
import {checkSyncStats} from './sync-budget.mjs';
import {checkCensus} from './guest-census.mjs';
import {checkJoin} from './join/check.mjs';
import {checkRegions} from './guest-regions.mjs';
import {parseGuestSymbols} from './guest-cpu.mjs';
import {packagedVariants, standaloneVariants, workerRegions} from '../scripts/guest-variants.mjs';
import {browserVariants} from '../scripts/browser-engine.mjs';
export {standaloneVariants};

const standalonePath = '/player/cores/dolphin/';
const standaloneGlue = 'dolphin-core-upstream.js';
const standaloneWasm = 'dolphin-core-upstream.wasm';
export const standaloneEntry = standalonePath + standaloneGlue;

// These controls select distinct binaries. Never send them to the guest
// as runtime flags. Verify the compiled mode again after each replay.
export const dispatchVariants = new Map([
  ['direct-block', {folder:'direct/', mode:1, linked:true}],
  ['count-transitions', {folder:'transitions/', mode:2, linked:true}]
]);

// Keep standalone pacing independent of the binary being compared.
export function guestVariant(name, {guest, targets, control}) {
  if (name === undefined) return dispatchVariants.get(control);
  const gpr = name === 'region-gpr';
  if ((workerRegions.includes(name) || gpr) && targets.length === 1 && targets[0] === 'emulatorjs-worker') {
    const base = browserVariants.get(gpr ? 'region-continue' : name);
    if (!guest || control !== 'sync-idle' || !base)
      throw Error('Use this worker BENCH_VARIANT only with sync-idle guest replay');
    return {...base, build:'worker-regions', folder:name + '/', ...(gpr && {gpr})};
  }
  if (browserVariants.has(name) && (!standaloneVariants.has(name) || targets.includes('direct'))) {
    if (!guest || targets.length !== 1 || targets[0] !== 'direct' || ![undefined, 'sync-idle'].includes(control))
      throw Error('Use this BENCH_VARIANT only with a direct guest replay and optional sync-idle control');
    return browserVariants.get(name);
  }
  const variant = standaloneVariants.get(name);
  if (!guest || !variant || targets.some(t => t !== 'webgpu') ||
      ![undefined, 'sync-idle', 'unlimited'].includes(control))
    throw Error('Use BENCH_VARIANT=' + [...standaloneVariants.keys()].join('|') +
      ' with the webgpu guest profile and a standalone pacing control only');
  return variant;
}

// Only installed on a fresh, loopback-only Playwright context. Neither demo
// server serves the instrumented binaries or accepts request paths as files.
export function guestAssets(options) {
  const dir = 'emulatorjs-build/guest/';
  return loadGuestAssets(name => readFileSync(dir + name), options);
}

export function loadGuestAssets(read, {linked, trace = false, sampleCpu = false, variant, regions}) {
  if (variant && variant.linked !== linked)
    throw Error(variant.linked ? 'Dispatch variants require the linked guest' : 'Expected standalone guest');
  const folder = variant?.folder ?? '';
  const digests = JSON.parse(read('digests.json'));
  if (!linked && variant) packagedVariants(digests);
  if (variant?.build === 'worker-regions') {
    const archives = workerRegions.map(name => digests[name + '/dolphin-thread-wasm.data']);
    if (archives.some(hash => !hash) || new Set(archives).size !== archives.length)
      throw Error('Missing or repeated worker archive. Run npm run build:guest-hosts.');
    if (variant.gpr) {
      const hash = digests[folder + 'dolphin-thread-wasm.data'];
      if (!hash || archives.includes(hash) || hash === digests['region-service/dolphin-thread-wasm.data'])
        throw Error('Missing or repeated GPR archive. Build and package with --guest-profile --hosts --gpr.');
    }
    if (folder === 'region-service/') {
      const service = digests[folder + 'dolphin-thread-wasm.data'];
      if (!service || archives.includes(service))
        throw Error('Missing or repeated service archive. Build and package with --guest-profile --hosts --service.');
    }
    if (folder === 'region-analysis/') {
      const path = folder + 'dolphin-thread-wasm.data';
      const hash = digests[path];
      if (!hash || Object.entries(digests).some(([name, digest]) => name !== path && digest === hash))
        throw Error('Missing or repeated analysis archive. Run npm run build:guest-analysis.');
    }
  }
  const assets = new Map();
  function verified(name) {
    if (variant && !digests[folder + name])
      throw Error(linked ? 'Missing dispatch variant. Run npm run build:guest-dispatch.'
        : 'Missing standalone variant. Run npm run build:guest-' + variant.build + '.');
    const body = read(folder + name);
    if (createHash('sha256').update(body).digest('hex') !== digests[folder + name])
      throw Error('Guest profile build mismatch for ' + name);
    return body;
  }
  function stage(prefix, name, contentType) {
    let body = verified(name);
    // Standalone boots inside a worker, outside page.addInitScript. Enable
    // marks on its verified test module only, without changing the file.
    if (trace && !linked && name.endsWith('.js'))
      body = Buffer.concat([Buffer.from('globalThis.dolphinGuestTrace=true;\n'), body]);
    if (regions === 'diagnostic' && !linked && name.endsWith('.js'))
      body = Buffer.concat([Buffer.from('globalThis.dolphinRegionDiagnostic=true;\n'), body]);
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
    stage(standalonePath, standaloneGlue, 'text/javascript');
    stage(standalonePath, standaloneWasm, 'application/wasm');
    assets.set(standalonePath + 'core.lock.json', {json:{schemaVersion:1, sha256:digests[folder + standaloneWasm]}});
  }
  const map = (linked ? 'dolphin_libretro.js' : standaloneGlue) + '.symbols';
  const symbols = sampleCpu && parseGuestSymbols(verified(map).toString());
  return {assets, symbols};
}

// The boot flags are read back from the profiling binary. Avoid changing
// more than one variable at a time when comparing against the default.
export const guestControls = new Map([
  ['zero-mask', 1], ['scalar', 2], ['legacy', 3], ['regshape-x64', 4],
  ['early-resume', 8], ['wake-slot', 16]
]);
const periodFields = 240;

// Read the CPU thread's wall clock (ms), throttle sleep and FlushGpu (µs)
// after capture. Validate the trace against the independent period snapshots.
function fieldIntervals(timeline, samples, fields) {
  if (!Array.isArray(timeline) || timeline.length !== 3 * (fields + 1) ||
      !timeline.every(n => Number.isFinite(n) && n >= 0))
    throw Error('Invalid guest timeline. Rebuild the guest profile.');
  const intervals = [];
  for (let i = 0; i <= fields; ++i) {
    const j = i * 3;
    if (i % periodFields === 0) {
      const s = samples[i / periodFields];
      if (s.wall !== timeline[j] || s.sleep !== timeline[j + 1] || s.gpuWait !== timeline[j + 2])
        throw Error('Guest timeline disagrees with period counters');
    }
    if (!i) continue;
    const prior = j - 3;
    const wall = timeline[j] - timeline[prior];
    const sleep = (timeline[j + 1] - timeline[prior + 1]) / 1000;
    const gpuWait = (timeline[j + 2] - timeline[prior + 2]) / 1000;
    if (wall < 0 || sleep < 0 || gpuWait < 0) throw Error('Guest timeline counter reset');
    intervals.push({wall, sleep, gpuWait});
  }
  return intervals;
}

function fieldStats(intervals, threshold) {
  const gaps = intervals.map(f => f.wall).sort((a, b) => a - b);
  const percentile = p => gaps[Math.ceil(p * gaps.length) - 1];
  const slow = intervals.filter(f => f.wall > threshold);
  const sum = key => slow.reduce((total, f) => total + f[key], 0);
  return {
    fieldP95Ms:percentile(.95), fieldP99Ms:percentile(.99), fieldMaxMs:gaps.at(-1),
    slowFields:slow.length, slowWallMs:sum('wall'), slowSleepMs:sum('sleep'), slowGpuWaitMs:sum('gpuWait')
  };
}

function countDelta(first, last, keys, kind) {
  const counts = {};
  for (const key of keys) {
    const a = first?.[key], b = last?.[key];
    if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b) || a < 0 || b < a)
      throw Error('Invalid guest ' + kind + ' counter ' + key + '. Rebuild the guest profile.');
    counts[key] = b - a;
  }
  return counts;
}

function transitionDelta(first, last, blocks) {
  const counts = countDelta(first.transitions, last.transitions,
    ['entries', 'linked', 'fallback', 'misses', 'pairs'], 'transition');
  const {entries, linked, fallback, misses, pairs} = counts;
  if (!entries || misses > entries || pairs > linked + fallback || pairs > blocks)
    throw Error('Inconsistent guest transition counters');
  return counts;
}

// Each sample counts ordinary modules emitted so far, before the browser's
// cache lookup. A block can be emitted multiple times. A hot block can run
// without emitting any new code in the period.
function emissionDelta(first, last, maxGprs) {
  const counts = countDelta(first.emitted, last.emitted,
    ['modules', 'ops', 'bytes', 'body', 'gprs'], 'emission');
  const {modules, ops, bytes, body, gprs} = counts;
  if (modules ? ops < modules || body < modules || bytes <= body || gprs > modules * maxGprs
              : ops || bytes || body || gprs)
    throw Error('Inconsistent guest emission counters');
  return counts;
}

export function guestMetrics({samples, fields, warmup, polls, hash, timeline, headroom, mask, fused,
  control:active, dispatch, speed, syncOnIdle, recovery, pictures:recording, syncStats, census, join,
  regions:regionStats}, control = 0,
  {marks, linked = false, cpu, variant, pacing, expectedRecovery, pictures = false, syncBudgetUs = 0, preViUs = 0,
    joinPolicy, regions, scheduler} = {}) {
  const direct = expectedRecovery !== undefined;
  const worker = variant?.build === 'worker-regions';
  const regionProfile = worker && variant.continuation && scheduler && cpu && !variant.gpr;
  if (variant?.gpr && !(worker && variant.continuation && scheduler && !cpu))
    throw Error('GPR diagnostics require the unsampled continuation worker');
  const clocked = direct || worker;
  const regionBuild = direct ? 'direct-regions' : worker ? 'worker-regions' : 'regions';
  if (Boolean(regions) !== (variant?.build === regionBuild) || (worker && (direct || regions !== 'on')) ||
      (regions && (linked !== clocked || !marks || (cpu && !regionProfile) || !['unlimited', 'sync-idle'].includes(pacing) ||
        (clocked && (!pictures || recovery || pacing !== 'sync-idle')))))
    throw Error('Unexpected region variant or replay configuration');
  checkRegions(regionStats, regions, variant);
  if (Boolean(variant?.diagnostic) !== (census !== undefined) ||
      (variant?.diagnostic && (!direct || !pictures || pacing !== 'sync-idle' || recovery || cpu)))
    throw Error('Unexpected block census or playback configuration');
  if (Boolean(variant?.joined) !== (join !== undefined) ||
      (joinPolicy !== undefined && (!direct || !join || !pictures || pacing !== 'sync-idle' || recovery || cpu)))
    throw Error('Four-block join probe mismatch. Rebuild the direct probe.');
  if (pictures !== (recording !== undefined) || (pictures && (!clocked || !marks || !recording)))
    throw Error('Guest picture probe mismatch. Rebuild the direct probe.');
  if (!variant?.unmatched && ['xfb', 'vi', 'viKinds', 'deadline', 'leadHalfLines', 'handoff']
      .some(k => recording?.[k] !== undefined))
    throw Error('Unexpected XFB or VI diagnostic in a non-attribution replay');
  if ((preViUs !== 0 || recording?.handoff?.budgetUs) && (!variant?.unmatched || variant.mode !== 29 ||
      !direct || !scheduler || regions !== 'diagnostic'))
    throw Error('Unexpected pre-VI FIFO handoff budget');
  if (recovery !== (worker ? false : expectedRecovery) || (clocked && (!linked || typeof recovery !== 'boolean')))
    throw Error('Guest timer policy mismatch. Rebuild the direct probe.');
  // In both engine-linked builds the frontend owns pacing at zero Dolphin throttle.
  const unlimited = pacing === 'unlimited';
  const sync = unlimited || pacing === 'sync-idle';
  if ((linked && unlimited) || speed !== (linked || unlimited ? 0 : 1))
    throw Error('Unexpected Dolphin speed limit. Rebuild the guest profile.');
  if (syncOnIdle !== sync || (linked && sync && !clocked))
    throw Error('Unexpected guest GPU synchronization');
  if ((!clocked && syncStats !== undefined) || (syncBudgetUs && (!direct || !pictures || recovery || sync)))
    throw Error('Unexpected guest FIFO synchronization policy');
  const expectedMask = control & 1 ? 0 : (0x8270000 | (control & 4 ? 1 << 28 : 0));
  if (mask !== expectedMask || ![0, 1].includes(fused) || ((control & 2) && fused))
    throw Error('Guest JIT configuration mismatch');
  if (active !== control) throw Error('Guest control mismatch. Rebuild the guest profile.');
  if (dispatch !== (variant?.mode ?? 0) || (variant && (variant.linked !== linked || control)))
    throw Error('Guest dispatch mismatch. Rebuild the guest profile.');
  if (fields !== 6 * periodFields || warmup !== 300 || samples?.length !== 7 || headroom !== 1 ||
      !Number.isSafeInteger(polls) || polls < 1 || !Number.isInteger(hash) || (hash >>> 0) !== hash)
    throw Error('Incomplete guest profile');
  const counting = dispatch === 2;
  if (!counting && samples.some(s => s.transitions !== undefined))
    throw Error('Unexpected guest transition counters');
  const periods = samples.slice(1).map((s, i) => {
    const prior = samples[i];
    const delta = name => {
      const n = s[name] - prior[name];
      if (!Number.isFinite(n) || n < 0) throw Error('Invalid guest counter ' + name);
      return n;
    };
    for (const sample of [prior, s]) {
      for (const key of ['blocks', 'compiles', 'newPresents']) {
        if ((sample[key] >>> 0) !== sample[key]) throw Error('Invalid guest counter ' + key);
      }
    }
    const wallMs = delta('wall'), ticks = delta('ticks');
    const blocks = (s.blocks - prior.blocks) >>> 0;
    if (!wallMs || !ticks || !blocks) throw Error('Missing CPU progress');
    const newPresents = delta('newPresents');
    if (!newPresents) throw Error('No fresh guest pictures during replay period');
    return {wallMs, ticks, blocks, newPresents, compiles:(s.compiles - prior.compiles) >>> 0,
      compileMs:delta('compile') / 1000, sleepMs:delta('sleep') / 1000,
      gpuWaitMs:delta('gpuWait') / 1000, gpuWaits:delta('gpuWaits'), discWaitMs:delta('discWait') / 1000};
  });
  const totals = Object.fromEntries(Object.keys(periods[0]).map(key =>
    [key, periods.reduce((sum, row) => sum + row[key], 0)]));
  const seconds = totals.wallMs / 1000;
  if (variant?.diagnostic) checkCensus(census, totals.blocks);
  if (join !== undefined) checkJoin(join, totals.blocks, joinPolicy);
  if (clocked) checkSyncStats(syncStats, syncBudgetUs, fields, totals.wallMs);
  if (unlimited && totals.sleepMs !== 0) throw Error('Unexpected throttle sleep in unlimited replay');
  const guestSeconds = totals.ticks / 486000000;
  const intervals = fieldIntervals(timeline, samples, fields);
  const slowThresholdMs = 2 * guestSeconds * 1000 / fields;
  const traced = pictures ? pictureIntervals(recording, intervals, samples, periodFields, Boolean(scheduler)) :
    intervals;
  const thread = marks && guestThreads(marks, traced, slowThresholdMs,
    {linked, direct, periodFields, cpu, scheduler, repeatContext:Boolean(scheduler && direct)});
  if (regionProfile && !(thread.all.cpuProfile.estimatedMs.fragment > 0))
    throw Error('No named region fragments in the gameplay CPU profile');
  if (variant?.unmatched && scheduler) {
    thread.xfb = summarizeXfb(recording, traced, thread);
    thread.vi = summarizeVi(recording, traced, thread);
    thread.deadline = summarizeDeadline(recording, traced, thread, preViUs, totals.wallMs);
  }
  const maxGprs = control & 4 ? 4 : 32;
  for (const [i, row] of periods.entries()) {
    const start = i * periodFields;
    Object.assign(row, fieldStats(intervals.slice(start, start + periodFields), slowThresholdMs));
    if (linked) row.emitted = emissionDelta(samples[i], samples[i + 1], maxGprs);
    if (counting) row.transitions = transitionDelta(samples[i], samples[i + 1], row.blocks);
  }
  if (linked) totals.emitted = emissionDelta(samples[0], samples.at(-1), maxGprs);
  if (counting) totals.transitions = transitionDelta(samples[0], samples.at(-1), totals.blocks);
  const diagnostic = census || regionStats?.diagnostic || regionProfile || variant?.gpr;
  return {seconds, speedPercent:diagnostic ? null : guestSeconds * 100 / seconds,
    guest:{fields, warmup, polls, hash, mask, fused, dispatch, speed, syncOnIdle, guestSeconds, ...totals,
      slowThresholdMs, ...fieldStats(intervals, slowThresholdMs), periods,
      ...(clocked && {recovery, syncBudgetUs:syncStats.budgetUs, syncStats}), ...(census && {census}),
      ...(join && {join}), ...(regionStats && {regions:regionStats}), ...(thread && {thread})}};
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

export async function measureGuest(page, result, control, {linked, finishTrace, finishCpu, ...options}) {
  await page.evaluate(() => {
    if (!window.scene.audioRunning()) throw Error('Audio is suspended');
    window.probe = window.scene.startProfile();
  });
  const raw = await result;
  const profile = await page.evaluate(() => {
    if (!window.scene.audioRunning()) throw Error('Audio is suspended');
    return window.probe.stop();
  });
  const marks = finishTrace && await finishTrace();
  const cpu = finishCpu && await finishCpu(marks);
  const metrics = guestMetrics(JSON.parse(raw), control, {marks, linked, cpu, ...options});
  // The browser probe surrounds the native window. Its counters include
  // warmup and IPC latency, so never use them to calculate guest rates.
  return {...metrics, profile:{captureVideo:false, includesWarmup:true, ...profile}};
}
