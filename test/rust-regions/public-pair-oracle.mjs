// SPDX-License-Identifier: GPL-2.0-or-later
// Exercise the benchmark adapter on the synthetic paired-call fixture.
// Borrow the same interpreter checks and real installation queue. Unlike
// offline capture replay, these words are generated entirely by the test.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {instrumentSites} from '../gpr-traffic/emit.js';
import {gatherAssembler} from './gather-store.mjs';
import {BatchPipeline} from './pipeline.js';
import {placedSnapshot} from './placement-proof.js';
import {bindPublicPair,markerGrowth} from './public-pair.js';
import {directWorkerPath} from './routes.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');

export async function checkPublicPair({core,api,lab,fprf,translate,claimEntries,assemble,
    assembleRegion,bigEndian},fixture,members,run) {
  const [entry,words] = fixture.programs[1];
  assert.equal(words.length,51);
  const source = hash(Uint32Array.from(words));
  const m = core.module;
  const session = (mode = 'timing',expected = source) => bindPublicPair(m,api,lab,
    {mode,recipe:{entry,source:expected}}, mode === 'hits' ? instrumentSites : undefined);
  const job = await translate(words,{entry});
  const capture = s => s.capture(m,job,job);
  if (fprf) {
    const refused = session();
    assert.throws(() => capture(refused),/public pair core/);
    await assert.rejects(refused.report(),/incomplete/);
    return;
  }
  const batch = new BatchPipeline(new WebAssembly.Module(readFileSync(directWorkerPath)));
  const claims = claimEntries(members.map(j => j.entry === entry ? job.fragment : j.fragment));
  const lowered = claims.map(f => batch.lower(f));
  const original = structuredClone(lowered);
  const i = claims.findIndex(f => f.entry === entry);
  assert.ok(i > 0 && i < claims.length-1);
  assert.notDeepEqual(claims[i].code,lowered[i].code);

  // Failure must remain fatal even when an optimizer catches the exception.
  const bad = session();
  capture(bad);
  assert.throws(() => capture(bad),/range/);
  await assert.rejects(bad.report(),/incomplete/);
  const stale = session();
  capture(stale);
  core.load(entry,bigEndian([words[0]^1]));
  try {
    assert.throws(() => stale.lower(claims,lowered),/binding/);
  } finally {
    core.load(entry,bigEndian([words[0]]));
  }
  await assert.rejects(stale.report(),/incomplete/);
  const missing = session();
  capture(missing);
  const reduced = claims.with(i,{...claims[i],entries:[]});
  assert.throws(() => missing.lower(reduced,lowered),/binding/);
  const wrong = session('hits','0'.repeat(64));
  capture(wrong);
  wrong.lower(claims,lowered);
  await assert.rejects(wrong.report(),/source digest/);
  assert.throws(() => wrong.snapshot(),/snapshot/);

  // Capture all three copies before another translation can reuse ANA1.
  const variants = [];
  let expected;
  for (const mode of ['control','timing','hits']) {
    const live = session(mode);
    capture(live);
    assert.throws(() => live.snapshot(),/snapshot/);
    const bodies = live.lower(claims,lowered);
    assert.deepEqual(lowered,original);
    for (const [j,body] of bodies.entries()) if (j !== i || mode === 'control') assert.equal(body,lowered[j]);
    const report = await live.report();
    await assert.rejects(live.report(),/incomplete/);
    const {input,output,before,after,marked} = report;
    assert.equal(input,hash(placedSnapshot(lowered[i])));
    assert.equal(before,lowered[i].code.length);
    assert.ok(after > before);
    expected ??= output;
    assert.equal(output,expected);
    if (mode === 'timing') assert.equal(output,hash(placedSnapshot(bodies[i])));
    if (mode === 'hits') assert.deepEqual(live.snapshot(),[0,0,0,0]);
    else assert.throws(() => live.snapshot(),/snapshot/);
    assert.equal(Boolean(marked),mode === 'hits');
    assert.equal(bodies[i].code.length,mode === 'control' ? before : after+marked);
    variants.push({mode,live,bodies,report});
  }

  const options = {...assemble,fragmentEntries:true};
  const baseline = assembleRegion(lowered,options);
  let timingSize;
  for (const {mode,live,bodies,report} of variants) {
    const regular = assembleRegion(bodies,options);
    if (mode === 'timing') timingSize = regular.bytes.length;
    if (mode === 'hits') {
      assert.ok(report.hintBytes > 0);
      assert.ok(markerGrowth(report,regular.bytes.length-timingSize));
    }
    for (const fifo of ['control','timing']) {
      const assembler = await gatherAssembler(m,fifo);
      const unit = assembler.assembleRegion(bodies,options);
      assert.deepEqual(unit.entries,baseline.entries);
      assert.deepEqual([unit.hintsDropped,unit.hintsConflicting],[0,0]);
      if (fifo === 'control') assert.deepEqual(unit.bytes,regular.bytes);
      const g = await assembler.report();
      assert.ok(g.sites >= g.helpers && g.helpers > 0);
      assert.equal(unit.bytes.length,regular.bytes.length+g.added);
      assert.equal(g.added > 0,fifo === 'timing');
      await run({members,unit,inline:false,direct:mode !== 'control',
        read:mode === 'hits' ? live.snapshot : undefined},mode,fifo);
    }
  }
}
