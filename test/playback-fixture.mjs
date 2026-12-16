// SPDX-License-Identifier: GPL-2.0-or-later
export function replayTrial(scene, variant, dispatch) {
  const count = scene === 'C' || scene === 'E' ? 120 : 240;
  const periods = Array.from({length:6}, () => ({ticks:1945944000, wallMs:4004, newPresents:count}));
  if (scene === 'D') --periods[2].newPresents;
  const fresh = 6 * count - Number(scene === 'D');
  const group = fields => ({fields, observedSwaps:fields});
  const pictures = {fresh:group(fresh), duplicate:group(1440-fresh), pending:group(0), noOutput:group(0)};
  const plan = {enabled:true, chainEnabled:true, queued:7, installed:7, bytes:1111, live:7, mapped:100,
    refused:0, hleRefused:0, dropped:0, installMs:1};
  const regions = {diagnostic:false, ...plan};
  for (const [k,v] of Object.entries(plan)) regions['start' + k[0].toUpperCase() + k.slice(1)] = v;
  const prepared = {state:'ready', total:9, compiled:7, deferred:2, modules:7, entries:100,
    codeBytes:1111, bytes:2000, declined:0, stale:0, invalid:0, refused:0, ms:100};
  return {variant, target:'direct', control:'sync-idle', browser:'test', holdA:true,
    preparation:{mode:'on', prepared}, gpu:{direct:true, readbacks:0, missPipe:0, missBg:0, skipDraw:0},
    seconds:24.024, speedPercent:100,
    profile:{ includesWarmup:true, captureVideo:false, audioUnderruns:0, firstFiveSeconds:0},
    guest:{regions, periods, speed:0, mask:0x8270000, syncOnIdle:true, dispatch, recovery:false,
      syncBudgetUs:0, fields:1440, warmup:300, hash:1, polls:1, fused:1, newPresents:fresh,
      ticks:6*1945944000, guestSeconds:24.024, wallMs:24024,
      thread:{pictures, admission:{}, all:{fields:1440, cpuMs:60, wallMs:24024},
        periods:periods.map(p => ({all:{fields:240, cpuMs:10, wallMs:p.wallMs}}))}}};
}
