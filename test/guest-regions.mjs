// SPDX-License-Identifier: GPL-2.0-or-later
export function regionMode(mode, {variant, control, traceGuest, sampleCpu, pictures, recovery}) {
  if (variant?.build === 'direct-regions') {
    if (control !== 'sync-idle' || !traceGuest || !pictures || sampleCpu || recovery ||
        !(variant.modes ? mode === 'diagnostic' : ['off', 'on', 'diagnostic'].includes(mode)))
      throw Error('Use BENCH_REGIONS with the direct sync-idle picture trace and diagnostic for region-modes');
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

export function checkRegions(r, mode, modes = false) {
  if (!mode && r === undefined) return;
  const on = mode !== 'off', diagnostic = mode === 'diagnostic';
  if (!r || !mode || r.diagnostic !== diagnostic)
    throw Error('Region probe mode mismatch');
  if (modes !== (r.modes !== undefined)) throw Error('Unexpected region mode counters');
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
}
