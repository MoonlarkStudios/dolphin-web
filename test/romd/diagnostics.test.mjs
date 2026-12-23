// SPDX-License-Identifier: GPL-2.0-or-later
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {verifiedReport} from './diagnostics.mjs';

test('a private release report requires exact, independent image and runtime identities',() => {
  const revision = 'b'.repeat(40);
  const dolphin = {version:'4.2.3-19',manifestSha256:'c'.repeat(64)};
  const first = {ms:10,modules:4,warmed:0,restored:true,
    compiler:{rewritten:1,direct:2,fallbacks:0}};
  const report = {
    schemaVersion:2,romdPlayerRevision:revision,emulatorJsVersion:'4.2.3',
    packageVersion:dolphin.version,packageManifestSha256:dolphin.manifestSha256,
    gpuStartupMs:20,wasmMemoryBytes:1024,rustEnabled:true,
    capabilities:{isolated:true,sharedMemory:true,webGpu:true,jspi:true},
    blockJit:{tableFull:false,engineRejections:0,transientRejections:0},
    compiler:{policy:true,requested:true,queuedFragments:{rewritten:1,direct:2},fallbackEvents:0},
    regions:{state:'ready',chainingObserved:true,preparationMs:10,modules:4,warmed:0},
    presentation:{active:true,direct:true,stalePicturesHeld:0,stalePicturesHeldAcrossLoad:0,
      restoreAcknowledged:true},
    audioContext:'running',
    audioDriver:{rateHz:48000,submittedFrames:1200,rejectedFrames:0,suspendedFrames:0,restarts:0,resets:1}
  };
  const valid = data => verifiedReport(data,dolphin,revision,true,first);
  assert.ok(valid(report));
  assert.equal(verifiedReport(report,dolphin,undefined,true,first),false);
  for (const change of [
    r => {r.romdPlayerRevision = 'd'.repeat(40);},r => {r.schemaVersion = 1;},
    r => {r.game = 'unexpected';},r => {r.compiler.queuedFragments.extra = true;},
    r => {r.presentation.stalePicturesHeld = '0';},r => {r.regions.warmed = 1;},
    r => {r.compiler.fallbackEvents = 1;},r => {delete r.audioDriver.resets;}
  ]) {
    const wrong = structuredClone(report);
    change(wrong);
    assert.equal(valid(wrong),false);
  }
});
