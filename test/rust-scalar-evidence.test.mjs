// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {existsSync,readFileSync} from 'node:fs';
import test from 'node:test';
import {digest as sha256} from '../scripts/player-package.mjs';
import {scalarEvidence} from './rust-regions/scalar-evidence.mjs';
import {scalarHeapGrowth} from './rust-regions/scalar-study.js';

const digest = '1'.repeat(64), source = '2'.repeat(64), input = '3'.repeat(64), output = '4'.repeat(64);
const mathDigest = '5'.repeat(64), loadDigest = '6'.repeat(64), bothDigest = '7'.repeat(64);
const empty = {runs:0,math:0,fused:0,overwritten:0,reads:0,bytes:0,digest:null};

function fixture() {
  const proof = {digest,entries:20,members:12,fragments:12,claimed:11,continuations:0,bytes:20000,relocations:90};
  const tables = {digest,fres:0,frsqrte:0}, audit = {net:500}, plan = {digest,moved:2};
  const batch = {digest,fragments:11,inputBytes:19000,outputBytes:17000};
  const regions = {entries:20,compiled:3,modules:3,total:3,refused:0,deferred:0,codeBytes:29000,bytes:33000};
  const config = {combined:true,weighted:{proof,plan,planDigest:digest,regions,batch},
    evidence:{...audit,tables},outputTables:tables};
  const verify = scalarEvidence({config},{source});
  return (id,mutate = () => {}) => {
    const probe = id === 'P' || id === 'H', both = id === 'D' || id === 'H';
    const arithmetic = both || id === 'B' ?
      {runs:4,math:12,fused:3,overwritten:4,reads:0,bytes:1200,digest:mathDigest} : empty;
    const loads = both || id === 'C' ?
      {runs:3,math:9,fused:2,overwritten:11,reads:5,bytes:1300,digest:loadDigest} : empty;
    // One owner receives both classes. Only H crosses an extra body
    // width boundary and a hint offset boundary due to the markers.
    const changed = both ? 5 : id === 'B' || id === 'C' ? 3 : 0;
    const marked = id === 'H' ? 2*7*19 : 0;
    const bodyBytes = changed ? 1+Number(id === 'H') : 0;
    const hintBytes = changed ? 2+Number(id === 'H') : 0;
    const added = arithmetic.bytes+loads.bytes+arithmetic.runs+loads.runs+2*changed;
    const heapBytes = 4*loads.runs;
    const scalar = {id,fragments:11,skipped:1,changed,arithmetic,loads,marked,added,bodyBytes,hintBytes,heapBytes,
      setupMs:1.2,digest:both ? bothDigest : changed ? '8'.repeat(64) : null};
    const fifo = 401+Number(both);
    const growth = fifo+420+(probe ? 77 : 0)+added+marked+bodyBytes+hintBytes+heapBytes;
    const codeBytes = regions.codeBytes+growth;
    const placement = {applied:true,plan,batch,proof:{...proof,...(probe && {tables})},
      ...(probe && {audit,outputTables:tables})};
    const prepared = {...regions,codeBytes,bytes:regions.bytes+growth,stale:0,declined:0,invalid:0,
      regionCompiler:{version:0x72c00025,mask:0x48270000,layout:0x225b3795},placement,planDigest:digest,
      gather:{link:1,modules:3,mode:'timing',added:fifo,sites:17,helpers:4,bytes:codeBytes,digest},
      publicPair:{mode:probe ? 'hits' : 'timing',input,output,source,before:600,after:1000,
        marked:probe ? 76 : 0,hintBytes:probe ? 1 : 0,setupMs:2},scalar};
    const row = structuredClone({preparation:{prepared},guest:{regions:{bytes:codeBytes,installed:3,mapped:20}},
      ...(probe && {rustPairCalls:[50,2,3,1],rustHits:id === 'P' ? 56 : 80}),
      ...(id === 'H' && {rustScalar:[8,3,10,3]})});
    const trial = {id,pass:probe ? 0 : 1};
    mutate(row.preparation.prepared,row,trial);
    return verify(trial,row);
  };
}

function resize(p,row,delta) {
  p.codeBytes += delta;
  p.bytes += delta;
  p.gather.bytes += delta;
  row.guest.regions.bytes += delta;
}

function probes() {
  const run = fixture();
  assert.deepEqual(run('P'),[50,2,3,1]);
  assert.deepEqual(run('H'),[50,2,3,1,8,3,10,3]);
  return run;
}

test('both classes must execute before either timed order, with at least one direct completion',() => {
  const run = fixture();
  assert.throws(() => run('H'));
  assert.throws(() => run('P',(_,r) => r.rustScalar = [0,0,0,0]));
  run('P');
  assert.throws(() => run('P'));
  assert.throws(() => run('A'));
  for (const visits of [[0,0,24,0],[14,10,0,0],[0,14,0,10],[1,2,3,4],[1,-1,1,23],[24]]) {
    assert.throws(() => run('H',(_,r) => r.rustScalar = visits));
  }
  for (const edit of [
    p => p.publicPair.marked -= 2, p => p.placement.proof.tables.digest = source,
    p => p.scalar.marked = 0, p => p.scalar.marked++, p => p.scalar.marked += 30,
    (_,r) => r.rustHits++, (_,r) => r.rustPairCalls = [0,52,3,1],
    (_,r,t) => t.pass = 1
  ]) assert.throws(() => run('H',edit));
  assert.deepEqual(run('H',(_,r) => r.rustScalar = [0,11,10,3]),[50,2,3,1,0,11,10,3]);
  assert.throws(() => run('H'));
  for (const id of 'DCBAABCD') assert.equal(run(id),undefined);
});

test('scalar receipt refuses missing classes, invalid operation accounting and extra diagnostics',() => {
  const run = fixture();
  for (const change of [
    s => s.digest = digest, s => s.loads.reads++, s => s.loads.digest = digest,
    s => s.bodyBytes++, s => s.arithmetic.bytes++
  ]) assert.throws(() => run('P',p => change(p.scalar)));
  run('P');
  for (const change of [
    s => s.skipped++, s => s.fragments--, s => s.changed = 8, s => s.setupMs = Infinity,
    s => s.digest = null, s => s.owners = [], s => s.arithmetic.fused = 13,
    s => s.arithmetic.math = 7, s => s.arithmetic.reads = 1, s => s.arithmetic.digest = 'bad',
    s => s.loads.runs = 0, s => s.loads.reads = 2, s => s.loads.math = 188,
    s => s.loads.overwritten++, s => s.loads.bytes = 0, s => s.loads.extra = 1,
    s => s.bodyBytes = 11, s => s.hintBytes = 181, s => s.added--, s => s.marked = -2
  ]) assert.throws(() => run('H',p => change(p.scalar)));
  run('H');
  for (const id of 'ABCD') for (const edit of [
    p => p.endian = {}, p => p.scalar.id = 'H', p => p.scalar.marked = 26,
    p => p.placement.batch.digest = output, p => p.publicPair.output = loadDigest,
    p => p.gather.digest = output, p => p.gather.mode = 'hits', p => p.planDigest = output,
    p => p.regionCompiler.mask = 0, p => p.placement.proof.tables = {},
    (_,r) => r.rustScalar = [0,0,0,0], (_,r) => r.rustHits = 0, (_,r) => r.outlineCounts = [],
    (_,r) => r.privateExits = [], (_,r,t) => t.pass = 0
  ]) assert.throws(() => run(id,edit));
});

test('selection binds neutral edits and the combined output independently of byte growth',() => {
  const run = probes();
  assert.throws(() => run('D',p => p.scalar.digest = input),/combined output/);
  assert.throws(() => run('B',p => p.scalar.arithmetic.digest = output),/selection/);
  assert.throws(() => run('C',p => p.scalar.loads.fused++),/selection/);
  run('B');
  assert.throws(() => run('C',(p,row) => {
    p.scalar.changed = 1;
    p.scalar.added -= 4;
    resize(p,row,-4);
  }),/selection/);
  for (const id of 'ACDDCAB') assert.equal(run(id),undefined);
  assert.throws(() => run('B',p => p.scalar.digest = input),/repeat/);
  assert.throws(() => run('D',p => p.scalar.bodyBytes++),/repeat/);
  assert.equal(run('D',p => p.scalar.setupMs++),undefined);
});

test('scalar audio context is validated consistently across every arm',() => {
  const run = fixture();
  function joined(_,r) {
    r.profile = {continuity:{source:'openal',gaps:[],
      gameplay:{seconds:24,uncoveredMs:0,worstGapMs:0,gapsOver1Ms:0}}};
  }
  run('P',joined);
  assert.throws(() => run('H'),/changed compiler input/);
  run('H',joined);
  assert.throws(() => run('A',(p,r) => {
    joined(p,r);
    r.profile.continuity.gameplay.gapsOver1Ms = 1;
  }),/Incomplete OpenAL context/);
  for (const id of 'ABCD') run(id,joined);
});

test('one heap record per mixed run and one section length per module',() => {
  const sites = n => ({relocs:[{kind:'hint'},...Array(n).fill({kind:'heap'}),{kind:'import'}]});
  assert.equal(scalarHeapGrowth([sites(25)],0),0);
  assert.equal(scalarHeapGrowth([sites(24)],1),4);
  assert.equal(scalarHeapGrowth([sites(20),sites(5)],1),5);
  assert.equal(scalarHeapGrowth([sites(25)],213),853);
  assert.equal(scalarHeapGrowth([sites(26)],213),852);
  assert.equal(scalarHeapGrowth([sites(4089)],1),5);
  assert.equal(scalarHeapGrowth([sites(4090)],1),4);
  const run = probes();
  assert.throws(() => run('B',p => p.scalar.heapBytes++),/framing/);
  assert.throws(() => run('D',p => p.scalar.heapBytes = 0),/framing/);
  assert.throws(() => run('C',p => p.scalar.heapBytes++),/selection/);
  assert.throws(() => run('D',(p,row) => resize(p,row,-12)),/installed size/);
});

const assembler = (process.env.DOLPHIN_SOURCE || 'vendor/wasm-dolphin')+'/src/aot-region-module.js';
const skip = !process.env.DOLPHIN_SOURCE && !existsSync(assembler) && 'Set DOLPHIN_SOURCE for the linked assembler';
test('predicted heap bytes match the pinned assembler at both length boundaries', {skip}, async () => {
  const source = readFileSync(assembler);
  assert.equal(sha256(source),'d94db9653c81c2dff73d5fa715118c21a5c5f0c00a39c2b1ade0095db8a5e340');
  const {assembleRegion} = await import('data:text/javascript;base64,'+source.toString('base64'));
  const opts = {helpers:{},memoryPages:1,sharedMemory:false,pcOffset:0,fragmentEntries:true};
  // Keep the instructions constant and vary only the number of tagged immediates.
  const code = [0], relocs = [];
  for (let i=0;i<4091;i++) {
    relocs.push({kind:'heap',name:'ram_base',form:'const',offset:code.length+1});
    code.push(65,128,130,128,128,0,26);
  }
  const owner = {entry:32,entries:[32],layout:0x225b3795,heapBases:[256,512],code:Uint8Array.of(...code,65,0,11)};
  const group = n => [{...owner,relocs:relocs.slice(0,n)}];
  const size = n => assembleRegion(group(n),opts).bytes.length;
  for (const [n,add] of [[25,1],[26,213],[4089,1],[4090,1]])
    assert.equal(size(n+add)-size(n),scalarHeapGrowth(group(n),add));
});

test('installation permits bounded section and FIFO framing and rejects unexplained growth',() => {
  const run = probes();
  assert.throws(() => run('A',(p,row) => resize(p,row,3)),/installed size/);
  assert.throws(() => run('D',(p,row) => resize(p,row,7)),/installed size/);
  assert.throws(() => run('B',(p,row) => {
    p.gather.added += 4;
    resize(p,row,4);
  }),/installed size/);
  assert.throws(() => run('C',(_,row) => row.guest.regions.bytes++));
  assert.equal(run('D',(p,row) => resize(p,row,1)),undefined);
  assert.equal(run('A',(p,row) => resize(p,row,-1)),undefined);
});
