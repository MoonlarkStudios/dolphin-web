// SPDX-License-Identifier: GPL-2.0-or-later
// Inspect the local JSON at the download boundary. Never include downloaded
// values, field names or parse errors in a qualification failure.
const count = value => Number.isSafeInteger(value) && value >= 0;
const positive = value => count(value) && value > 0;

function matches(value, expected) {
  if (typeof expected === 'function') return expected(value);
  if (expected === null || typeof expected !== 'object') return value === expected;
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === Object.keys(expected).length &&
    Object.entries(expected).every(([k,child]) => Object.hasOwn(value,k) && matches(value[k],child));
}

export function verifiedReport(report,dolphin,revision,rust,first) {
  const {compiler} = first;
  const queuedFragments = {rewritten:compiler.rewritten,direct:compiler.direct};
  if (report?.schemaVersion === 1) {
    return /^4\.2\.3-1[6-8]$/.test(dolphin.version) && report.packageVersion === dolphin.version &&
      report.rustEnabled === rust && matches(report.compiler?.queuedFragments,queuedFragments) &&
      report.regions?.state === 'ready' && report.regions.chainingObserved === true;
  }
  if (typeof revision !== 'string' || !/^[a-f0-9]{40}$/.test(revision)) return false;
  return matches(report,{
    schemaVersion:2,romdPlayerRevision:revision,emulatorJsVersion:dolphin.version.split('-')[0],
    packageVersion:dolphin.version,packageManifestSha256:dolphin.manifestSha256,
    gpuStartupMs:count,wasmMemoryBytes:positive,rustEnabled:rust,
    capabilities:{isolated:true,sharedMemory:true,webGpu:true,jspi:true},
    blockJit:{tableFull:value => typeof value === 'boolean',engineRejections:count,transientRejections:count},
    compiler:{policy:true,requested:rust,queuedFragments,fallbackEvents:compiler.fallbacks},
    regions:{state:'ready',chainingObserved:true,preparationMs:first.ms,modules:first.modules,warmed:first.warmed},
    presentation:{active:true,direct:true,stalePicturesHeld:count,stalePicturesHeldAcrossLoad:count,
      restoreAcknowledged:first.restored ? true : null},
    audioContext:'running',
    audioDriver:{rateHz:positive,submittedFrames:count,rejectedFrames:count,
      suspendedFrames:count,restarts:count,resets:count}
  });
}
