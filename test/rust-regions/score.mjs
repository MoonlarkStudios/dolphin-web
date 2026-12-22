// SPDX-License-Identifier: GPL-2.0-or-later
import {playbackScenes} from '../compare-playback.mjs';

function median(values) {
  if (!values.length || !values.every(Number.isFinite)) throw Error('Missing timing metric');
  const sorted = values.toSorted((a,b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

// Input comes from the verified replay ledger. Use the average of the two
// paired ratios for a scene. Dividing the average costs would change the
// result when native costs differ between orders.
export function score(rows) {
  if (rows.length !== 2 * playbackScenes.length) throw Error('Expected two timing orders');
  const scenes = playbackScenes.map(([scene]) => {
    const pair = rows.filter(row => row.scene === scene);
    const [a, b] = pair;
    if (pair.length !== 2 || a.pass !== 1 || b.pass !== 2 ||
        !pair.every(row => [row.cppRatio, row.rustRatio, row.native?.cpu, row.cpp?.cpu, row.rust?.cpu]
          .every(v => Number.isFinite(v) && v > 0) && Number.isFinite(row.cpuChangePercent)))
      throw Error('Missing paired CPU timings for ' + scene);
    return {scene, cppRatio:(a.cppRatio + b.cppRatio) / 2, rustRatio:(a.rustRatio + b.rustRatio) / 2,
      cpuChangePercent:pair.map(row => row.cpuChangePercent),
      controlChangePercent:100 * (b.cpp.cpu / a.cpp.cpu - 1)};
  });
  const rustRatio = median(scenes.map(s => s.rustRatio));
  const change = key => median(rows.map(row => row.rust[key] - row.cpp[key]));
  return {scenes, medianNativeMultiples:{cpp:median(scenes.map(s => s.cppRatio)), rust:rustRatio},
    remainingCpuCutPercent:{three:100 * Math.max(0, 1 - 3 / rustRatio), two:100 * Math.max(0, 1 - 2 / rustRatio)},
    medianPairedChange:{preparationMs:change('prep'), installedBytes:change('code'),
      fieldP99Ms:change('p99'), slowFields:change('slow'), uncoveredAudioMs:change('uncovered'),
      warmupAudioMs:change('warmupAudioMs'), gameplayAudioMs:change('gameplayAudioMs'),
      dropped:change('drops')},
    mostUncoveredGameplayMs:{
      cpp:Math.max(...rows.map(row => row.cpp.gameplayAudioMs)),
      rust:Math.max(...rows.map(row => row.rust.gameplayAudioMs))},
    sameFreshPictures:rows.every(row => row.cpp.fresh === row.rust.fresh)};
}
