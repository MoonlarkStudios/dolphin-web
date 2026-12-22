// SPDX-License-Identifier: GPL-2.0-or-later
import {checkBoundaries} from './guest-boundaries.mjs';
import {checkReturns} from './guest-returns.mjs';
import {checkTraffic} from './gpr-traffic/metrics.mjs';

export function regionMode(mode, {variant, control, traceGuest, sampleCpu, pictures, recovery}) {
  if (variant?.build === 'worker-regions') {
    if (mode !== 'on' || control !== 'sync-idle' || !traceGuest || !pictures ||
        (sampleCpu && (!variant.continuation || variant.gpr)) || recovery)
      throw Error('Use BENCH_REGIONS=on with the worker sync-idle picture trace');
    return mode;
  }
  if (variant?.build === 'direct-regions') {
    if (control !== 'sync-idle' || !traceGuest || !pictures || sampleCpu || recovery ||
        !(variant.modes || variant.returns || variant.unmatched ?
          mode === 'diagnostic' : ['off', 'on', 'diagnostic'].includes(mode)))
      throw Error('Use BENCH_REGIONS with the direct sync-idle picture trace and diagnostic for mode or return counters');
    return mode;
  }
  if (mode === undefined && variant?.build !== 'regions') return;
  if (variant?.build !== 'regions' || !['off', 'on', 'diagnostic'].includes(mode) ||
      !['unlimited', 'sync-idle'].includes(control) || !traceGuest || sampleCpu)
    throw Error('Use BENCH_REGIONS=off|on|diagnostic with the traced, idle-synchronized standalone regions variant');
  return mode;
}

const count = n => Number.isSafeInteger(n) && n >= 0;

export function setRegionPolicy(enabled) {
  if (window === window.top || location.pathname !== '/player/frame.html') return;
  const url = new URL(location.href);
  url.searchParams.set('aot', enabled ? '1' : '0');
  url.searchParams.set('aotsample', '0');
  history.replaceState(history.state, '', url);
}

// Executed in the test page. Keep keys, addresses and individual errors in the iframe.
export function preparation() {
  const frame = document.querySelector('#view iframe').contentWindow;
  const events = frame.__aotProgressLog ?? [];
  const last = events.findLast(e => e.type === 'done' || e.type === 'start');
  const installs = events.filter(e => e.type === 'install');
  if (events.some(e => e.fatal) || installs.some(e => e.error || e.failed))
    throw Error('Region preparation or cached installation failed');
  if (last?.type !== 'done') return null;
  return {
    first:installs[0]?.firstLaunch === true,
    loaded:installs.reduce((n, e) => n + e.loaded, 0),
    total:last.total, compiled:last.compiled, deferred:last.deferred,
    refused:last.refused, ms:last.ms
  };
}

export async function waitForRegions(page, cold) {
  await page.waitForFunction(preparation, undefined, {timeout:180000, polling:500});
  // The optimizer can schedule a second pass for stale modules after done.
  await page.waitForTimeout(3000);
  const report = await page.evaluate(preparation);
  checkPreparation(report, cold);
  return report;
}

export function checkPreparation(report, cold) {
  if (!report || report.first !== cold ||
      ![report.loaded, report.total, report.compiled, report.deferred, report.refused].every(count) ||
      !report.total || !(Number.isFinite(report.ms) && report.ms >= 0) ||
      (cold ? !report.compiled || report.loaded : !report.loaded))
    throw Error('Missing cold compilation or warm region cache evidence');
}

function checkTransitions(summary, expected) {
  const {sites,total,top1,top8,top64,classes} = summary ?? {};
  const keys = ['mtmsr','rfi','mftb','mffs','fpscrWrite','spr','cache','branch','load','store',
    'fp','integer','other','unknown'];
  if (!classes || Object.keys(summary).length !== 6 || Object.keys(classes).length !== keys.length ||
      !keys.every(k => count(classes[k])) || keys.reduce((sum,k) => sum + classes[k], 0) !== total ||
      total !== expected)
    throw Error('Invalid region transitions');
  checkConcentration(sites, total, top1, top8, top64, 'region transitions');
}

function checkConcentration(sites, total, top1, top8, top64, label) {
  if (![sites,total,top1,top8,top64].every(count) || sites > total || Boolean(sites) !== Boolean(total))
    throw Error('Invalid ' + label);
  // Even the most evenly distributed band must leave room for the next
  // highest remaining count. All observed sites have at least one hit.
  let last = 0, sum = 0, limit = total;
  for (const [rank, hits] of [[1,top1],[8,top8],[64,top64],[sites,total]]) {
    const end = Math.min(rank, sites), n = end - last;
    const delta = hits - sum;
    if (n ? delta < n || Math.ceil(delta / n) > limit : delta !== 0)
      throw Error('Invalid ' + label);
    if (n) limit = Math.floor(delta / n);
    last = end;
    sum = hits;
  }
}

function checkRfi(r) {
  const keys = ['completed','slow','trapped','interpreted'];
  const stats = r.rfi;
  if (!stats || Array.isArray(stats) || Object.keys(stats).length !== keys.length ||
      !keys.every(k => Object.hasOwn(stats, k) && count(stats[k])))
    throw Error('Invalid rfi counters');
  // A slow helper either traps before the terminal exit or contributes
  // one completion. Cached interpreter callbacks form a separate population.
  const {completed, slow, trapped} = stats;
  if (trapped > slow || trapped > r.stops || slow - trapped > completed ||
      completed > r.calls - r.notEntry - r.stops)
    throw Error('Inconsistent rfi counters');
}

function checkUnmatched(r) {
  const u = r.unmatched;
  const keys = ['continued','notEntry','stops','escaped','rfi','unknown','live','verified','guardReady',
    'ready','sites','top1','top8','top64','direct','indirect','other','unavailable','frameMisses','depthCap'];
  if (!u || Array.isArray(u) || Object.keys(u).length !== keys.length ||
      !keys.every(k => Object.hasOwn(u, k) && count(u[k])))
    throw Error('Invalid unmatched counters');
  // A single guest return can miss many nested frames before a match. Only
  // returns escaping the outermost frame enter the destination histogram.
  if (u.continued + u.notEntry + u.stops + u.escaped + u.rfi + u.unknown !== r.calls ||
      u.notEntry !== r.notEntry || u.stops !== r.stops || u.rfi !== r.rfi?.completed || u.unknown ||
      u.direct + u.indirect + u.other + u.unavailable !== u.escaped ||
      u.verified > u.live || Math.max(u.live,u.guardReady) > u.escaped ||
      u.ready > Math.min(u.verified,u.guardReady) || u.verified - u.ready > u.escaped - u.guardReady ||
      u.frameMisses < u.escaped || Math.max(u.frameMisses,u.depthCap) > 0xffffffff)
    throw Error('Inconsistent unmatched counters');
  checkConcentration(u.sites, u.escaped, u.top1, u.top8, u.top64, 'unmatched concentration');
}

function checkContinuation(r) {
  const c = r.continuation;
  const keys = ['initial','fragments','fragmentNotEntry','escaped','resumed','escapedAgain',
    'notEntry','slowChains'];
  if (!c || Array.isArray(c) || Object.keys(c).length !== keys.length ||
      !keys.every(k => Object.hasOwn(c, k) && count(c[k])))
    throw Error('Invalid continuation counters');
  // Each escaped first call may start at most one more invocation. A
  // second escape always returns to dispatch, even with budget remaining.
  const initialMisses = r.notEntry - c.notEntry;
  // Every successful cross-region chain either used an exact cache hit
  // or completed the full lookup (including when caching is disabled).
  if (c.slowChains > r.chained || c.initial !== r.calls - c.resumed || c.fragments > c.initial ||
      c.fragmentNotEntry > Math.min(c.fragments, initialMisses) ||
      initialMisses - c.fragmentNotEntry > c.initial - c.fragments ||
      c.resumed > Math.min(c.escaped, r.chained) || c.escapedAgain + c.notEntry > c.resumed ||
      c.escaped > c.initial - initialMisses ||
      c.escaped + c.escapedAgain > r.calls - r.notEntry - r.stops - r.rfi.completed)
    throw Error('Inconsistent continuation counters');
}

export function checkRegions(r, mode, {modes = false, transitions, boundaries, returns, rfi, unmatched,
  continuation, archived, gpr = false} = {}) {
  if (!mode && r === undefined) return;
  const on = mode !== 'off', diagnostic = mode === 'diagnostic';
  if (!r || !mode || r.diagnostic !== diagnostic)
    throw Error('Region probe mode mismatch');
  if (gpr !== ('gpr' in r) || (gpr && (!continuation || mode !== 'on')))
    throw Error('Unexpected GPR diagnostics');
  if (gpr) checkTraffic(r.gpr);
  if (modes !== (r.modes !== undefined)) throw Error('Unexpected region mode counters');
  if (transitions && diagnostic) {
    if (Object.keys(r.transitions ?? {}).length !== 2) throw Error('Incomplete region transitions');
    checkTransitions(r.transitions?.exit, r.chainMissing);
    checkTransitions(r.transitions?.entry, r.chainBreaks);
  } else if ('transitions' in r) throw Error('Unexpected region transitions');
  if (diagnostic && boundaries) checkBoundaries(r.boundaries, r.transitions?.exit);
  else if ('boundaries' in r) throw Error('Unexpected region boundaries');
  if ((returns && !diagnostic) || (!returns && 'returns' in r)) throw Error('Unexpected region returns');
  if (!(rfi && diagnostic) && 'rfi' in r) throw Error('Unexpected rfi counters');
  if (unmatched ? !diagnostic || !rfi : 'unmatched' in r) throw Error('Unexpected unmatched counters');
  if (continuation && diagnostic ? !rfi || unmatched : 'continuation' in r) throw Error('Unexpected continuation counters');
  if (modes) {
    const {scans, fe, otherwise, mapped, verified, enabled, pending, partial, fp} = r.modes ?? {};
    if (!diagnostic || ![scans, fe, otherwise, mapped, verified, enabled, pending, partial, fp].every(count) ||
        !scans || fe > scans || otherwise > fe || mapped > otherwise ||
        Math.max(verified, enabled, pending, partial + fp) > mapped)
      throw Error('Invalid region mode counters');
  }
  for (const prefix of ['', 'start']) {
    const get = key => r[prefix ? prefix + key[0].toUpperCase() + key.slice(1) : key];
    if (get('enabled') !== on || !get('chainEnabled') ||
        !Number.isFinite(get('installMs')) || get('installMs') < 0 ||
        !['queued','installed','bytes','live','mapped','refused','hleRefused','dropped']
          .every(key => count(get(key))) ||
        get('live') > get('installed') ||
        ['installed','bytes','live','mapped'].some(key => Boolean(get(key)) !== on))
      throw Error('Invalid region installation or enablement');
  }
  // Dropping stale code is part of gameplay. Installation is preparation.
  if (r.startDropped > r.dropped) throw Error('Region drop counter reset');
  for (const key of ['Installed','Bytes','Queued','Refused','HleRefused','InstallMs']) {
    if (r['start' + key] !== r[key[0].toLowerCase() + key.slice(1)])
      throw Error('Region installation changed during replay');
  }

  const counters = ['totalCycles','idleCycles','regionCycles','calls','notEntry','stops',
    'modeRefusals','falseHits','chainBreaks','chained','chainBudget','chainMissing',
    'chainRefused','le','fe0','fe1','lsqeOff'];
  if (!diagnostic) {
    if (counters.some(key => key in r)) throw Error('Timed region trial contained diagnostics');
    return;
  }
  if (!counters.every(key => count(r[key])) || r.totalCycles <= r.idleCycles ||
      r.regionCycles > r.totalCycles - r.idleCycles || r.notEntry + r.stops > r.calls ||
      (!r.calls && r.regionCycles) || Math.max(r.le,r.fe0,r.fe1,r.lsqeOff) > r.modeRefusals)
    throw Error('Invalid region execution counters');
  if (returns) checkReturns(r, archived);
  if (rfi) checkRfi(r);
  if (unmatched) checkUnmatched(r);
  if (continuation) checkContinuation(r);
}
