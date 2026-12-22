// SPDX-License-Identifier: GPL-2.0-or-later
// Exercise the existing optional worker's failure path on a local baseline.
// Install the same route on both sides. Playwright routing affects the HTTP
// cache. Never intercept the core, media requests or a different snapshot.
import {profiles} from '../hardware/settings.mjs';

const check = ok => { if (!ok) throw Error('Qualification failed at region warmup'); };

function verify({variant,level,profile,seconds,diagnostics,identity,version},mode) {
  check(variant === 'baseline' && version === '4.2.3-12' && level === 'compatibility' &&
    Object.hasOwn(profiles,profile) && seconds === 30 && diagnostics === true &&
    /^[0-9a-f]{64}$/.test(identity) && ['unavailable','normal'].includes(mode));
}

export function validateWarmup(row) {
  const {warmup,regions} = row;
  if (warmup === undefined) return;
  verify(row,warmup?.mode);
  check(row.motionEnabled === false && !row.pipeline && !row.steering && row.restored &&
    warmup.requests === 1 && Number.isSafeInteger(regions?.modules) && regions.modules > 0 &&
    Number.isSafeInteger(regions.warmed) && regions.warmed >= 0 && regions.warmed <= regions.modules &&
    (warmup.mode === 'normal' ? regions.warmed > 0 : regions.warmed === 0));
}

// A changed roster is a result in its own right. Show it rather than
// selecting only trials where the optional worker changed no totals.
export function samePreparation(rows) {
  const modes = ['unavailable','normal','normal','unavailable'];
  const fixed = ['modules','entries','bytes','codeBytes','declined','invalid','stale',
    'total','compiled','refused','deferred'];
  const [first] = rows;
  return rows.length === modes.length && rows.every((r,i) =>
    r.position === i && r.warmup?.mode === modes[i] && r.suite === first.suite &&
    r.identity === first.identity && r.browser === first.browser && r.profile === first.profile &&
    fixed.every(k => Number.isSafeInteger(r.regions?.[k]) && r.regions[k] >= 0 &&
      r.regions[k] === first.regions[k]));
}

export async function routeWarmup(context,origin,config) {
  const mode = config.warmup;
  verify(config,mode);
  check(/^http:\/\/localhost:\d+$/.test(origin) && new URL(origin).origin === origin &&
    !config.motion && !config.pictures && !config.direct && !config.placement &&
    !config.seed && !config.steering);
  const url = origin+'/dolphin/lab/'+config.identity+'/data/cores/dolphin-webgpu/region-compiler.js';
  let requests = 0, settled = 0, failed = false;
  await context.route(url,async route => {
    try {
      check(route.request().url() === url && route.request().method() === 'GET');
      ++requests;
      if (mode === 'normal') await route.continue();
      else await route.abort('failed');
      ++settled;
    } catch {
      failed = true;
      await route.abort('failed').catch(() => {});
    }
  });
  return () => {
    check(!failed && requests === 1 && settled === 1);
    return {mode,requests};
  };
}
