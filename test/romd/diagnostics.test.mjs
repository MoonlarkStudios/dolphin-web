// SPDX-License-Identifier: GPL-2.0-or-later
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {verifiedReport} from './diagnostics.mjs';
import {imagePin,playerEntry} from './image-pin.mjs';

test('the expected frame tracks the selected image across updates and rollback',() => {
  const origin = 'http://localhost:8081';
  assert.equal(playerEntry(origin,{}),origin+'/');
  for (const digit of ['a','b','a']) {
    const entrySha256 = digit.repeat(64);
    assert.equal(playerEntry(origin,{entrySha256}),origin+'/?v='+entrySha256);
  }
  for (const entrySha256 of [null,0,'','9'.repeat(63),'b'.repeat(64)+'&extra=true']) {
    assert.throws(() => playerEntry(origin,{entrySha256}));
  }
});

test('an immutable image may change only the versioned Dolphin pin',() => {
  const revision = 'e'.repeat(40);
  const dolphin = {version:'4.2.3-20',manifestSha256:'a'.repeat(64),
    archiveSha256:'b'.repeat(64),sourceCommit:'c'.repeat(40)};
  const local = {schemaVersion:2,version:'4.2.3',cores:['dolphin','mgba'],dolphin};
  const next = {...dolphin,version:'4.2.3-21',manifestSha256:'d'.repeat(64)};
  assert.equal(imagePin(local),dolphin);
  assert.equal(imagePin(local,revision,() => local),dolphin);
  assert.equal(imagePin(local,revision,id => {
    assert.equal(id,revision);
    return {...local,dolphin:next};
  }),next);
  for (const id of ['HEAD','',revision.slice(1),revision+'~1',null]) {
    let read = false;
    assert.throws(() => imagePin(local,id,() => { read = true; return local; }));
    assert.equal(read,false);
  }
  for (const pin of [{...local,cores:['dolphin']},{...local,version:'4.2.4'},
    {...local,schemaVersion:3},{...local,dolphin:null},
    ...[{version:dolphin.version},{sourceCommit:'bad'},{archiveSha256:''},
      {manifestSha256:'bad'},{extra:true},{version:'4.2.3-21/other'}]
      .map(overrides => ({...local,dolphin:{...next,...overrides}}))])
    assert.throws(() => imagePin(local,revision,() => pin));
  assert.throws(() => imagePin(local,revision,() => { throw Error('Missing commit'); }));
});

test('distribution metadata must be complete and bind both archives to the selected version',() => {
  const revision = 'e'.repeat(40);
  const base = 'https://github.com/MoonlarkStudios/dolphin-web/releases/download/v4.2.3-20/dolphin-web-4.2.3-20';
  const files = {archiveUrl:base+'.tar.gz',sourceUrl:base+'-source.tar.gz',
    sourceBytes:25276078,sourceSha256:'1'.repeat(64)};
  const dolphin = {version:'4.2.3-20',manifestSha256:'a'.repeat(64),
    archiveSha256:'b'.repeat(64),sourceCommit:'c'.repeat(40),...files};
  const release = {version:'4.2.3',dolphin};
  const local = {version:'4.2.3',dolphin:{version:'4.2.3-21',manifestSha256:'d'.repeat(64),
    archiveSha256:'e'.repeat(64),sourceCommit:'f'.repeat(40)}};
  assert.equal(imagePin(local,revision,() => release),dolphin);
  assert.equal(imagePin(release,revision,() => release),dolphin);
  assert.equal(imagePin(release,revision,() => local),local.dolphin);
  for (const name of Object.keys(files)) {
    const partial = {...dolphin};
    delete partial[name];
    assert.throws(() => imagePin(local,revision,() => ({...release,dolphin:partial})));
  }
  for (const diff of [{archiveUrl:files.sourceUrl},{sourceUrl:files.sourceUrl.replaceAll('-20','-19')},
    {sourceBytes:0},{sourceBytes:1.5},{sourceBytes:512*1024*1024+1},{sourceSha256:'bad'},{extra:true}]) {
    assert.throws(() => imagePin(local,revision,() => ({...release,dolphin:{...dolphin,...diff}})));
  }
  assert.throws(() => imagePin(release,revision,() =>
    ({...release,dolphin:{...dolphin,sourceSha256:'2'.repeat(64)}})));
});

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
