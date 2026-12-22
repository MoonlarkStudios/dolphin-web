// SPDX-License-Identifier: GPL-2.0-or-later
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readRegion, readSites, replaceRegionBody, retained, summarizeSites, walkSites} from './desktop/machine/fallback-census.mjs';

const owner = 'r00000004_f00000004';
const head = [0,2,64,3,64,2,64,2,64,2,64,11];
const tail = [11,11,11,11];

function fixture() {
  const vec = bytes => [bytes.length, ...bytes];
  const name = str => vec([...Buffer.from(str)]);
  const section = (id, bytes) => [id, ...vec(bytes)];
  const custom = (label, bytes) => section(0, [...name(label), ...bytes]);
  const names = ['r00000004_dispatch','r00000004_inner','r00000004_exit',owner];
  const imports = ['read_u32','region_chain'].flatMap(s => [...name('env'), ...name(s), 0, 0]);
  const code = [...head, 65,0,4,64,16,0,11,11,18,3, ...tail];
  const bytes = Uint8Array.of(0,97,115,109,1,0,0,0,
    ...section(1,[1,96,0,0]), ...section(2,[2, ...imports]), ...section(3,[4,0,0,0,0]),
    ...custom('metadata.code.branch_hint',[1,5,1,head.length+2,1,0]),
    ...section(10,[4,2,0,11,2,0,11,2,0,11,...vec(code)]),
    ...custom('region-entries',[4,0,0,0,8,0,0,0]),
    ...custom('name',section(1,[4,...names.flatMap((n,i) => [i+2,...name(n)])])));
  const digest = createHash('sha256').update(bytes).digest('hex');
  return {bytes, body:{name:owner, index:5, wasmBytes:code.length, digest, ms:10}};
}

test('compile-only replacement preserves sibling bodies, names and branch direction across LEB widths', () => {
  const {bytes,body} = fixture();
  const source = readRegion(bytes), old = source.bodies.get(body.index);
  const [[at,likely]] = old.hints;
  assert.deepEqual(replaceRegionBody(bytes,body.index,old),Buffer.from(bytes));
  const code = Buffer.concat([old.code.subarray(0,at),Buffer.alloc(130,1),old.code.subarray(at)]);
  const hints = new Map([[at+130,likely]]);
  const result = readRegion(replaceRegionBody(bytes,body.index,{code,hints}));
  assert.deepEqual(result.names,source.names);
  assert.deepEqual(result.entries,source.entries);
  for (const [index,original] of source.bodies) {
    const target = result.bodies.get(index);
    assert.deepEqual(target.code,index === body.index ? code : Buffer.from(original.code));
    assert.deepEqual(target.hints,index === body.index ? hints : original.hints);
  }
  for (const invalid of [new Map(),old.hints,new Map([[at+130,!likely]]),new Map([[at+131,likely]])])
    assert.throws(() => replaceRegionBody(bytes,body.index,{code,hints:invalid}));
  assert.throws(() => replaceRegionBody(bytes,body.index,{code:code.subarray(0,-1),hints}));
  assert.throws(() => replaceRegionBody(bytes,body.index,{code,hints:new Map([[at+130,1]])}));
  assert.throws(() => replaceRegionBody(bytes,1000,old));
});

test('retained code must agree on digest, identity, length and every call target', () => {
  const {bytes, body} = fixture();
  const m = readRegion(bytes);
  assert.equal(m.inner, 3);
  assert.deepEqual([...m.entries], [4,8]);
  assert.equal(m.names.get(5), owner);
  const check = (b, input = bytes) => [...retained([b], () => input)];
  const [{sites}] = check(body);
  assert.equal(sites.coldBytes, 2);
  assert.equal(sites.blocks.length, 2);
  assert.equal(sites.blocks[0].integerMemory, 1);
  assert.equal(sites.blocks[1].inner, 1);
  assert.deepEqual([...sites.tails], [m.inner]);
  for (const change of [{name:'wrong'}, {index:3}, {wasmBytes:1}, {digest:'0'.repeat(64)}])
    assert.throws(() => check({...body, ...change}));
  assert.throws(() => check(body, bytes.slice(0,-1)));
  assert.throws(() => readRegion(bytes.slice(0,-1)));
  assert.throws(() => [...retained([body, body], () => bytes)]);
});

test('nested disfavored arms count bytes once, without treating immediate data as calls', () => {
  const data = [0xfd,12,...Array(8).fill([16,1]).flat(),26];
  const outer = [65,0,4,64,1,5];
  const nested = [65,0,4,64,16,0,11];
  const code = Uint8Array.from([0, ...data, ...outer, ...nested, 11, 65,0,13,0, 11]);
  const likely = 1 + data.length + 2;
  const hints = new Map([[likely,true],[likely+outer.length,false],[code.length-3,false]]);
  const {counts, coldBytes} = readSites(code, ['interpret','system'], hints);
  assert.equal(coldBytes, nested.length);
  assert.deepEqual(counts, {interpret:1, helper:1, hintedHelper:1});
  assert.throws(() => readSites(code, ['unknown'], hints));
  assert.throws(() => readSites(code, ['interpret'], new Map([[3, false]])));
  assert.throws(() => readSites(code.slice(0,-1), ['interpret'], hints));
});

test('separate FP arithmetic from paired memory using the original helper arguments', () => {
  const call = bytes => [32,0,65,...bytes,65,4,65,1,65,0,32,0,32,58,54,2,0xf0,5,16,0];
  const arithmetic = call([0xb2,0x80,0x80,0x80,1]); // primary 4, XO 25
  const memory = call([0x80,0x80,0x80,0x80,0x7e]); // primary 56
  const code = Uint8Array.from([...head, ...arithmetic, ...arithmetic, 11, ...arithmetic, ...memory, ...tail]);
  const {counts, blocks} = readSites(code, ['fp'], new Map(), true);
  assert.equal(counts.fp, 4);
  assert.equal(counts.fpMath, 3);
  assert.equal(counts.fpMemory, 1);
  assert.equal(counts.duplicateMath, 1);
  assert.equal(blocks[1].duplicateMath, undefined);
  assert.throws(() => readSites(code.with(head.length+1, 1), ['fp'], new Map(), true));
});

test('the FP observer sees unsigned operands, the active entry and only enclosing cold arms', () => {
  const call = [32,0,65,0xb2,0x80,0x80,0xe0,0x7e,65,0x7c,65,1,65,0,32,0,32,58,54,2,0xf0,5,16,0];
  const code = Uint8Array.from([...head,65,0,4,64,...call,11,11,...call,...tail]);
  const seen = [];
  const {blocks} = walkSites(code,['fp'],new Map([[head.length+2,false]]),{
    onFp:(block,site,cold) => seen.push({block,site,cold})
  });
  const site = {pc:0xfffffffc,word:0xec000032,math:true,memory:false};
  assert.deepEqual(seen,[{block:blocks[0],site,cold:true},{block:blocks[1],site,cold:false}]);
  assert.equal(blocks[0].hintedMath,1);
  assert.equal(blocks[1].hintedMath,undefined);
});

test('the alternate arm is unreachable only after a decoded constant true condition', () => {
  const call = [32,0,65,0xb2,0x80,0x80,0xe0,0x7e,65,4,65,1,65,0,32,0,32,58,54,2,0xf0,5,16,0];
  const choice = [4,64,1,5,...call,11];
  // The second condition ends with the same bytes inside local.get 65, nop.
  const code = Uint8Array.from([0,65,1,...choice,32,65,1,...choice,11]);
  const seen = [];
  walkSites(code,['fp'],new Map(),{
    onFp:(_block,_site,_cold,arm) => seen.push([arm.constantTrue,...arm.then])
  });
  assert.deepEqual(seen,[[true,1],[false,1]]);
});

test('the weight of an owner is never multiplied by sites or visits', () => {
  const body = {name:owner, ms:5, wasmBytes:1024};
  const sites = {counts:{gqr:5, inner:1}, blocks:[{gqr:4},{gqr:1},{}], coldBytes:256};
  const row = {body, sites, innerBytes:32768, entries:1024};
  const counter = {hits:[12,0,9], misses:2, early:1};
  const summarize = hits => summarizeSites([row], 20, new Map([[owner,{...counter,hits}]]));
  const {covered, screens, groups} = summarize(counter.hits);
  assert.equal(covered.starts, 21);
  assert.equal(screens.substantial.percent, 25);
  assert.equal(screens.largeInner.misses, 2);
  assert.equal(groups.gqr.sites, 5);
  assert.equal(groups.gqr.repeated.percent, 25);
  assert.equal(groups.gqr.reached.percent, 25);
  assert.equal(groups.gqr.starts, 12);
  assert.equal(summarize([0,0,9]).groups.gqr.reached.percent, 0);
  assert.equal(summarizeSites([row], 20, new Map()).groups.gqr.marked.percent, 0);
  assert.throws(() => summarize([0]));
});
