// SPDX-License-Identifier: GPL-2.0-or-later
// Synthetic call-order experiment with ordinary browser tiering.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {readRegion, readSites} from '../desktop/machine/fallback-census.mjs';
import {inlineDecisions} from '../desktop/machine/path-inlining.mjs';
import {compilerTrace} from './compiler-browser.mjs';
import {callTierLog} from './call-tier-log.mjs';
import {machineChrome, targetOf} from './machine-chrome.mjs';

function edge(bytes, indices, mode, extra) {
  const m = readRegion(bytes);
  const {code,hints} = m.bodies.get(indices.caller);
  const calls = [];
  const {blocks} = readSites(code,m.imports,hints,false,undefined,(block,target,tail) =>
    calls.push({block,target,tail}));
  const target = targetOf(bytes,indices.caller), leaf = targetOf(bytes,indices.leaf);
  const split = mode === 'copy' || mode === 'budget';
  const ordinary = split ? targetOf(bytes,m.imports.length+m.bodies.size-1) : leaf;
  if (split) {
    assert.equal(ordinary.name,target.name.replace('_f','_return_'));
    assert.equal(ordinary.bodyBytes,leaf.bodyBytes+(mode === 'budget' ? 29 : 0));
  }
  assert.equal(target.bodyBytes,code.length);
  assert.equal(blocks.length,2 + extra);
  assert.equal(blocks[0].guestCall,1);
  assert.deepEqual(calls.map(c => c.target),[leaf.index,ordinary.index,m.inner+1,m.inner]);
  const normalFirst = mode === 'normal';
  const decide = events => inlineDecisions(calls,events)(blocks[0],leaf.index,normalFirst,ordinary.index);
  decide([]);
  const signature = (index,normalize = false) => {
    const body = m.bodies.get(index);
    const code = body.code.slice();
    if (normalize) {
      // The private call follows all public owners, so the two module
      // sizes differ at exactly this verified immediate.
      const at = indices.privateCall;
      assert.ok(ordinary.index < 128 && leaf.index < 128);
      assert.deepEqual([...code.subarray(at-1,at+5)],[16,128|ordinary.index,128,128,128,0]);
      code[at] = 128|leaf.index;
    }
    return createHash('sha256').update(code).update(JSON.stringify([...body.hints])).digest('hex');
  };
  return {calls, target, leaf, ordinary, normalFirst, decide, callerHash:signature(target.index),
    ...(split && {normalized:signature(target.index,true),privateHash:signature(ordinary.index)}),
    leafHash:signature(leaf.index), inner:m.bodies.get(m.inner).code.length};
}

async function compare({bytes,mode}, {indices, labels, cases, extra, ...input}) {
  const work = await mkdtemp(join(tmpdir(),'dolphin-call-tiers-'));
  try {
    const body = edge(bytes,indices,mode,extra);
    const path = join(work,'synthetic.wasm');
    await writeFile(path,bytes,{flag:'wx',mode:0o600});
    const eager = await machineChrome(path,indices.caller,join(work,'eager'),{traceInlining:true});
    const {product, jsVersion, codeBytes, instructionBytes, nodes} = eager;
    const samples = [];
    for (const depth of [0,64]) {
      const expected = cases.find(c => c.depth === depth);
      const dir = await mkdtemp(join(work,'sample-'));
      const program = new URL('./call-tier-browser.mjs', import.meta.url);
      const {trace,result} = await compilerTrace(program, [], dir,
        {...input,encoded:Buffer.from(bytes).toString('base64'),expected}, 45000);
      const {calls, caps} = result;
      assert.deepEqual([result.product,result.jsVersion],[product,jsVersion]);
      assert.deepEqual([calls,caps],[131072,depth ? 131072 : 0]);
      const lines = (await readFile(trace,'utf8')).split('\n');
      samples.push({depth,calls,caps,...callTierLog(lines,body,depth === 64)});
    }
    return {product,jsVersion,callerHash:body.callerHash,leafHash:body.leafHash,mode,labels,bytes:bytes.length,
      digest:createHash('sha256').update(bytes).digest('hex'),
      caller:body.target.bodyBytes,leaf:body.leaf.bodyBytes,inner:body.inner,
      ...(body.ordinary !== body.leaf && {privateBytes:body.ordinary.bodyBytes,
        normalized:body.normalized,privateHash:body.privateHash}),
      eager:{codeBytes,instructionBytes,nodes,...body.decide(eager.inlining)}, samples};
  } finally {
    await rm(work,{recursive:true,force:true});
  }
}

export async function callTiers(build,privateReturn) {
  const rows = [];
  for (const [neighbors,extra] of [[1,0],[20,0],[1,60],[20,60]]) {
    const {modules, ...fixture} = await build({neighbors,extra,privateReturn});
    // Compact original with small and large dispatchers, then all three
    // layouts of the larger caller. Every sample gets a fresh browser.
    for (const arm of modules) {
      if (!privateReturn && !extra && arm.mode !== 'original') continue;
      rows.push(await compare(arm,fixture));
    }
  }
  const {product,jsVersion} = rows[0];
  const callers = new Map(), clones = new Map();
  for (const row of rows) {
    assert.deepEqual([row.product,row.jsVersion],[product,jsVersion]);
    assert.equal(row.leafHash,rows[0].leafHash);
    const key = row.caller + '/' + row.mode;
    const signature = row.normalized ?? row.callerHash;
    if (callers.has(key)) assert.equal(signature,callers.get(key));
    else callers.set(key,signature);
    if (row.privateBytes) {
      if (clones.has(row.mode)) assert.equal(row.privateHash,clones.get(row.mode));
      else clones.set(row.mode,row.privateHash);
      if (row.mode === 'copy') {
        assert.equal(signature,callers.get(row.caller+'/original'));
        assert.equal(row.privateHash,row.leafHash);
      }
    }
  }
  assert.equal(callers.size,privateReturn ? 6 : 4);
  assert.equal(clones.size,privateReturn ? 2 : 0);
  return {product,jsVersion,rows};
}
