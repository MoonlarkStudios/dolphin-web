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

function previousImage() {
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
  return {report,dolphin,revision,first};
}

test('a private release report requires exact, independent image and runtime identities',() => {
  const {report,dolphin,revision,first} = previousImage();
  const valid = data => verifiedReport(data,dolphin,revision,true,first,'2');
  assert.ok(valid(report));
  assert.equal(verifiedReport(report,dolphin,undefined,true,first,'2'),false);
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

test('new reports require exact region outcomes and reject a silent schema downgrade',() => {
  const {report,dolphin,revision,first} = previousImage();
  // A new player can use the previous player's exact Dolphin package.
  // Never select a schema just because it matches the downloaded data.
  const outcomes = {deferred:1,refused:2,declined:3,invalid:4,stale:5,assemblyFallback:true};
  const latest = {...report,schemaVersion:3,regions:{...report.regions,...outcomes}};
  const sample = {...first,...outcomes,rejected:12};
  const verify = (data,live = sample,schema) => verifiedReport(data,dolphin,revision,true,live,schema);
  assert.ok(verify(latest));
  assert.ok(verify(latest,sample,'3'));
  assert.ok(verify(report,sample,'2'));
  assert.equal(verify(report),false);
  assert.equal(verify(latest,sample,'2'),false);
  assert.equal(verify({...latest,schemaVersion:2},sample,'2'),false);
  assert.equal(verify({...report,schemaVersion:3}),false);
  assert.equal(verify(latest,first),false);
  assert.equal(verify(latest,{...sample,rejected:11}),false);
  assert.equal(verify({...latest,regions:{...latest.regions,warmed:5}},{...sample,warmed:5}),false);
  for (const schema of ['','1','03','4',3,null]) assert.equal(verify(latest,sample,schema),false);
  for (const [key,value] of Object.entries(outcomes)) {
    const wrong = structuredClone(latest);
    delete wrong.regions[key];
    assert.equal(verify(wrong),false);
    wrong.regions[key] = value === true ? false : value+1;
    assert.equal(verify(wrong),false);
    for (const invalid of [null,'private',-1,1.5,Number.MAX_SAFE_INTEGER+1]) {
      wrong.regions[key] = invalid;
      assert.equal(verify(wrong,{...sample,[key]:invalid}),false);
    }
  }
  const zero = {deferred:0,refused:0,declined:0,invalid:0,stale:0,assemblyFallback:false};
  const clean = {...latest,regions:{...latest.regions,...zero}};
  assert.ok(verify(clean,{...sample,...zero,rejected:0}));
  assert.equal(verify({...latest,regions:{...latest.regions,extra:'private'}}),false);
  for (const rust of [true,false]) {
    const queuedFragments = {rewritten:0,direct:0};
    const compiler = {policy:true,requested:rust,queuedFragments,fallbackEvents:Number(rust)};
    const live = {...sample,compiler:{...queuedFragments,fallbacks:Number(rust)}};
    assert.ok(verifiedReport({...latest,rustEnabled:rust,compiler},dolphin,revision,rust,live));
  }
});

test('legacy downloads stay restricted to the original package range',() => {
  const first = {compiler:{rewritten:0,direct:0}};
  for (const number of [15,16,17,18,19,20]) {
    const version = '4.2.3-'+number;
    const report = {schemaVersion:1,packageVersion:version,rustEnabled:false,
      compiler:{queuedFragments:first.compiler},regions:{state:'ready',chainingObserved:true}};
    assert.equal(verifiedReport(report,{version},undefined,false,first),number >= 16 && number <= 18);
    assert.equal(verifiedReport(report,{version},undefined,false,first,'3'),false);
  }
});
