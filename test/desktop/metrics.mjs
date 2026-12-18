import {compareGuest, standaloneVariants} from '../guest.mjs';
import {browserVariants} from '../../scripts/browser-engine.mjs';
import {checkJoin, joinTrials} from '../join/check.mjs';

const fields = 1440, period = 240, frequency = 486000000;

// Accept only one completed capture. Boot, failed restore and teardown output
// must never be mistaken for a short (and therefore "fast") sample.
export function desktopProfile(stdout) {
  const prefix = '[desktop-profile]';
  const rows = stdout.split('\n').filter(line => line.startsWith(prefix));
  if (rows.length !== 1) throw Error('Expected a single successful desktop checkpoint replay');
  return JSON.parse(rows[0].slice(prefix.length));
}

export function desktopMetrics(stdout, unlimited) {
  return desktopResult(desktopProfile(stdout), unlimited);
}

export function desktopResult(data, unlimited, idleSync = unlimited) {
  const {samples, timeline, polls, hash, warmup, fused, speed, syncOnIdle, adapter} = data;
  if (data.cpu !== 'JIT64' || data.renderer !== 'Vulkan' || data.dualCore !== true ||
      data.frequency !== frequency || ![0, 1].includes(fused) || speed !== (unlimited ? 0 : 1) ||
      syncOnIdle !== idleSync || typeof adapter !== 'string' || !adapter.trim() ||
      /llvmpipe|lavapipe|swiftshader|software/i.test(adapter))
    throw Error('Unexpected desktop CPU, Vulkan adapter or pacing configuration');
  if (data.fields !== fields || warmup !== 300 || !Array.isArray(samples) || samples.length !== 7 ||
      !Number.isSafeInteger(polls) || polls <= 0 || hash !== (hash >>> 0) ||
      !Array.isArray(timeline) || timeline.length !== fields + 1 ||
      !timeline.every((t, i) => Number.isFinite(t) && t >= 0 && (!i || t > timeline[i - 1])))
    throw Error('Incomplete desktop replay');
  for (const [i, sample] of samples.entries()) {
    if (sample.wall !== timeline[i * period] || !Number.isFinite(sample.cpu) || sample.cpu < 0 ||
        ![sample.ticks, sample.presents, sample.newPresents].every(n => Number.isSafeInteger(n) && n >= 0))
      throw Error('Invalid desktop sample');
  }
  const periods = samples.slice(1).map((s, i) => {
    const first = samples[i];
    const ticks = s.ticks - first.ticks;
    const cpuMs = s.cpu - first.cpu;
    const newPresents = s.newPresents - first.newPresents;
    if (ticks <= 0 || cpuMs <= 0 || newPresents <= 0 || newPresents > s.presents - first.presents)
      throw Error('Missing desktop CPU or video progress');
    return {ticks, cpuMs, wallMs:s.wall - first.wall, presents:s.presents - first.presents, newPresents};
  });
  const total = key => periods.reduce((n, p) => n + p[key], 0);
  const wallMs = timeline.at(-1) - timeline[0];
  const guestSeconds = total('ticks') / frequency;
  const gaps = timeline.slice(1).map((t, i) => t - timeline[i]).sort((a, b) => a - b);
  return {
    target:'desktop', speedPercent:100 * guestSeconds / (wallMs / 1000),
    guest:{fields, warmup, polls, hash, fused, speed, syncOnIdle, periods, wallMs, guestSeconds,
      cpuMs:total('cpuMs'), presents:total('presents'), newPresents:total('newPresents'),
      fieldP99Ms:gaps[Math.ceil(.99 * fields) - 1],
      slowFields:gaps.filter(ms => ms > 2000 * guestSeconds / fields).length}
  };
}

const timedProbe = name => browserVariants.has(name) && !browserVariants.get(name).diagnostic &&
  browserVariants.get(name).build !== 'direct-regions';

export function players(unlimited, variants = [], direct = false) {
  if (direct && unlimited) throw Error('The direct browser host owns field pacing');
  const known = name => (standaloneVariants.has(name) && name !== 'regions') || (direct && timedProbe(name));
  if (new Set(variants).size !== variants.length || !variants.every(known))
    throw Error('Expected distinct standalone variants or browser variants with --direct');
  // RetroArch budgets VI fields even when Dolphin reports a zero speed cap.
  const selected = (catalog, prefix) => variants.filter(name => catalog.has(name)).map(name => prefix + name);
  const targets = ['desktop', 'webgpu', ...selected(standaloneVariants, 'webgpu-')];
  if (!unlimited) targets.push('emulatorjs-worker');
  if (direct) targets.push('direct', ...selected(browserVariants, 'direct-'));
  return targets;
}

export function browserPlayer(target) {
  const match = /^(webgpu|direct)-(.+)$/.exec(target);
  if (!match) return {player:target, mode:0};
  const [, player, candidate] = match;
  if (player === 'direct' && joinTrials.has(candidate))
    return {player, ...joinTrials.get(candidate)};
  const catalog = player === 'direct' ? browserVariants : standaloneVariants;
  return {player, candidate, mode:catalog.get(candidate).mode};
}

export function directTarget(variants) {
  if (variants.length > 1 || (variants.length && !timedProbe(variants[0])))
    throw Error('Use at most one direct compiler variant for timers or sync');
  return variants.length ? 'direct-' + variants[0] : 'direct';
}

export function compareTimers(results, target, reversed) {
  if (results.length !== 2) throw Error('Expected two timer trials');
  const {mode} = browserPlayer(target);
  for (const [i, row] of results.entries()) {
    const g = row.guest;
    if (row.target !== target || g.dispatch !== mode || g.recovery !== (reversed ? i === 0 : i === 1) ||
        g.speed !== 0 || g.syncOnIdle !== false || !g.thread?.admission || g.thread.all.cpuProfile)
      throw Error('Mismatched timer, direct engine or tracing configuration');
    checkPictures(row, false);
  }
  compareGuest(results[0].guest, results[1].guest);
}

// Put the control between the default and the candidate so each runs
// first and last when the order is reversed.
export const syncModes = ['off', 'full', 'bounded'];

function checkDirectTrial(row, reference, target, sync, budgetUs) {
  const {mode, player, candidate} = browserPlayer(target);
  const g = row.guest, full = sync === 'full';
  if (player !== 'direct' || row.target !== target || row.variant !== candidate || g.dispatch !== mode ||
      row.browser !== reference.browser || row.holdA !== true || g.mask !== reference.guest.mask ||
      g.recovery !== false || g.speed !== 0 || g.syncOnIdle !== full ||
      row.control !== (full ? 'sync-idle' : undefined) || g.syncBudgetUs !== (sync === 'bounded' ? budgetUs : 0) ||
      !g.thread?.all || g.thread.all.cpuProfile || !g.thread.admission || !g.thread.pictures)
    throw Error('Mismatched sync policy, direct engine or tracing configuration');
  compareGuest(reference.guest, g);
}

export function matchedTargets(variants) {
  if (variants.length < 2 || new Set(variants).size !== variants.length ||
      !variants.every(name => timedProbe(name) || joinTrials.has(name)))
    throw Error('Expected at least two distinct timed direct variants for matched playback');
  return variants.map(name => 'direct-' + name);
}

// For these saves, match both the independent presentation counter and the
// swap trace. A faster guest that skipped pictures is a different workload.
export function compareMatched(results, variants, reversed) {
  const targets = matchedTargets(variants);
  if (results.length !== targets.length) throw Error('Incomplete matched playback comparison');
  if (reversed) targets.reverse();
  let prepared;
  for (const [i, row] of results.entries()) {
    checkDirectTrial(row, results[0], targets[i], 'full', 0);
    checkPictures(row, false);
    const g = row.guest;
    if (browserVariants.get(row.variant).joined) {
      checkJoin(g.join, g.blocks, browserPlayer(row.target).joinPolicy);
      prepared ??= g.join;
      if (['installed', 'rejected', 'bytes', 'skipped'].some(k => prepared[k] !== g.join[k]))
        throw Error('Mismatched prepared four-block join modules');
    }
    let offset = 0;
    for (const {newPresents} of g.periods) {
      offset += newPresents - period;
      if (Math.abs(newPresents - period) > 1 || Math.abs(offset) > 1)
        throw Error('Mismatched fresh picture cadence for ' + row.target);
    }
    if (offset !== 0 || g.newPresents !== fields || g.thread.pictures.fresh?.fields !== fields)
      throw Error('Expected one fresh picture per field for ' + row.target);
  }
}

// A missed picture threshold is itself useful evidence in this experiment.
// Keep the rejected capture and suppress its speed. Other failures remain fatal.
export function compareSync(results, target, reversed, budgetUs) {
  if (results.length !== syncModes.length) throw Error('Expected three direct sync trials');
  const policies = reversed ? [...syncModes].reverse() : syncModes;
  const reference = results[policies.indexOf('off')];
  return results.map((row, i) => {
    const sync = policies[i];
    checkDirectTrial(row, reference, target, sync, budgetUs);
    const pictureError = pictureMismatch(row, false);
    return {...row, sync, pictureError, speedPercent:pictureError ? null : row.speedPercent};
  });
}

// These checkpoints produce one XFB per VI. Allow a GPU completion to
// straddle a sample boundary. Throughput needs matched work. During paced
// playback missed pictures are a result in their own right, so report them
// but reject a sustained shortfall of more than 10% in any four-second span.
function pictureMismatch({target, guest}, unlimited, reference) {
  const tolerance = unlimited || target === 'desktop' ? 1 : period / 10;
  if (guest.periods?.length !== fields / period)
    throw Error('Missing fresh pictures for ' + target);
  let mismatch = null;
  for (const [i, {newPresents}] of guest.periods.entries()) {
    const native = reference ? reference.guest.periods[i]?.newPresents : period;
    if (!Number.isSafeInteger(newPresents) || newPresents <= 0 || !Number.isSafeInteger(native) || native <= 0)
      throw Error('Invalid fresh pictures for ' + target);
    if (Math.abs(newPresents - period) > tolerance || Math.abs(newPresents - native) > tolerance)
      mismatch ??= `Mismatched fresh pictures for ${target} in period ${i + 1} (${newPresents} of ${period}, ` +
        `reference ${native}, tolerance ${tolerance})`;
  }
  return mismatch;
}

export function checkPictures(row, unlimited, reference) {
  const mismatch = pictureMismatch(row, unlimited, reference);
  if (mismatch) throw Error(mismatch);
}

export function comparePlayers(results, unlimited, {variants = [], sampleCpu = false, direct = false} = {}) {
  const targets = players(unlimited, variants, direct);
  const reference = results.find(row => row.target === 'desktop');
  if (results.length !== targets.length || !targets.every(t => results.some(row => row.target === t)))
    throw Error('Missing or duplicate benchmark target');
  for (const {target, guest} of results) {
    const {player, mode} = browserPlayer(target);
    if (target !== 'desktop') {
      if (guest.dispatch !== mode || !!guest.thread?.all?.cpuProfile !== sampleCpu)
        throw Error('Mismatched browser binary or CPU sampling');
    }
    checkPictures({target, guest}, unlimited, reference);
    const hostPaced = player === 'emulatorjs-worker' || player === 'direct';
    if (guest.syncOnIdle !== unlimited || guest.speed !== (unlimited || hostPaced ? 0 : 1))
      throw Error('Mismatched playback settings');
    compareGuest(reference.guest, guest);
  }
}
