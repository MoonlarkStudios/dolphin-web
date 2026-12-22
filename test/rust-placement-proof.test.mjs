// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {placementProof} from './rust-regions/placement-proof.js';

const a = 0x100, b = 0x200, c = 0x300;

function member(entry) {
  return {entry,ranges:[[a,c+32]],hash:'1'.repeat(16),sha256:'2'.repeat(64),extraEntries:[entry+4]};
}

function leb(value,signed = false) {
  return [0,7,14,21].map(n => 128 | ((value >>> n) & 127))
    .concat(signed ? (value >> 28) & 127 : value >>> 28);
}

function fragment(entry,ram = 0x8000_0000,l1 = 0x9000_0000,delta = 9) {
  const code = Uint8Array.of(0,0x41,...leb(ram,true),0x28,2,...leb(l1+delta),
    0x10,...leb(0),0x10,...leb(0),0x12,...leb(0),0x12,...leb(0),0x04,0x40,0x0b,0x0b);
  return {entry,entries:[entry,entry+4,entry+8],layout:5,heapBases:[ram,l1],code,relocs:[
    {kind:'heap',offset:2,form:'const',name:'ram_base'},
    {kind:'heap',offset:9,form:'offset',name:'l1_base'},
    {kind:'import',offset:15,name:'helper'},
    {kind:'call',offset:21,targetPc:c},
    {kind:'jump',offset:27,targetPc:b},
    {kind:'dispatch',offset:33},
    {kind:'hint',offset:38,likely:true},
    {kind:'hint',offset:38,likely:false}
  ]};
}

function capture(proof,members,fragments,refused = [],claimed = fragments,module = 0) {
  proof.capture({module,members},{fragments,refused},claimed);
}

function single(edit = () => {},...bases) {
  const proof = placementProof(), f = fragment(a,...bases), m = member(a);
  edit(f,m);
  capture(proof,[m],[f]);
  return proof.report();
}

test('arbitrary unit order, heap rebasing and separate refusals produce the same aggregate', async () => {
  const joint = placementProof(), split = placementProof();
  const first = fragment(a), second = fragment(b), tail = fragment(a+16);
  const refusal = {entry:c,reason:'too-large'};
  joint.continuation(a,tail);
  capture(joint,[member(a),member(b),member(c)],[first,second,tail],[refusal]);
  const f = entry => fragment(entry,64,128);
  capture(split,[member(c)],[],[refusal]);
  capture(split,[member(b)],[f(b)]);
  const resumed = f(a+16);
  split.continuation(a,resumed);
  capture(split,[member(a)],[f(a),resumed]);
  assert.deepEqual(first,fragment(a));
  first.code.fill(1);
  second.entries.reverse();
  tail.relocs.length = 0;
  const receipt = await joint.report();
  assert.deepEqual(receipt,await split.report());
  const {digest,...counts} = receipt;
  assert.match(digest,/^[0-9a-f]{64}$/);
  assert.deepEqual(counts,{members:3,refused:1,fragments:3,continuations:1,claimed:3,
    entries:9,bytes:3*42,relocations:24});
});

test('digest binds source, raw bytes, layout, entry order, displacement and ordered relocation data', async () => {
  const original = await single();
  for (const edit of [
    f => f.code[0]++,
    f => f.layout++,
    f => f.entries.reverse(),
    f => f.relocs[2].name += '2',
    f => f.relocs[3].targetPc += 4,
    f => f.relocs[4].targetPc += 4,
    f => f.relocs[6].likely = false,
    f => f.relocs.reverse(),
    f => f.relocs.pop(),
    (_,m) => m.ranges[0][1] += 4,
    (_,m) => m.extraEntries[0] += 4,
    (_,m) => m.flags = 1,
    (_,m) => m.hash = '0'.repeat(16),
    (_,m) => m.sha256 = '3'.repeat(64)
  ]) assert.notEqual((await single(edit)).digest,original.digest);
  assert.notEqual((await single(undefined,64,128,65535)).digest,original.digest);
});

test('continuations follow the submitting member, including work resumed late in the unit', async () => {
  async function run(owner,reason,module) {
    const proof = placementProof(), tail = fragment(a+16);
    proof.continuation(owner,tail);
    const bodies = [fragment(a),fragment(b),tail];
    capture(proof,[member(a),member(b),member(c)],bodies,[{entry:c,reason}],bodies,module);
    return (await proof.report()).digest;
  }
  const control = await run(a,'too-large',0);
  assert.notEqual(control,await run(b,'too-large',0));
  assert.notEqual(control,await run(a,'hash-mismatch',0));
  assert.notEqual(control,await run(a,'too-large',1));
});

test('binds both emitted and public entries, even for hidden fragments and trimmed alternate entries', async () => {
  function run(reverse,edit) {
    const proof = placementProof(), first = fragment(a), second = fragment(b), hidden = fragment(c);
    first.entries.push(c);
    second.entries.push(a+4);
    edit?.(hidden,second);
    const claimed = reverse ? [second,{...first,entries:[a,a+8,c]}] :
      [first,{...second,entries:[b,b+4,b+8]}];
    capture(proof,[member(a),member(b),member(c)],
      reverse ? [second,first,hidden] : [first,second,hidden],[],claimed);
    return proof.report();
  }
  const control = await run(false);
  assert.equal(control.claimed,2);
  assert.equal(control.entries,7);
  assert.notEqual(control.digest,(await run(true)).digest);
  assert.notEqual(control.digest,(await run(false,f => f.code[0]++)).digest);
  assert.notEqual(control.digest,(await run(false,(_,f) => f.entries.pop())).digest);
});

test('refuses invalid heap sites without masking damaged instructions or overlapping immediates', () => {
  for (const edit of [
    f => f.code[1]++,
    f => f.code[2] = 0,
    f => f.code[6] &= 15,
    f => f.code[13] |= 0x10,
    f => f.heapBases[0] += 4,
    f => f.relocs[1].name = 'other',
    f => f.relocs[1].form = 'other',
    f => f.relocs[3].offset = 4,
    f => f.relocs[3].kind = 'other'
  ]) assert.throws(() => single(edit),/placement proof/);
  assert.throws(() => single(undefined,64,128,65536),/heap value/);
});

test('missing, changed or ambiguous claims and unresolved continuations invalidate the entire capture', async () => {
  for (const fail of [
    (p,f) => capture(p,[member(b)],[]),
    (p,f) => capture(p,[member(b)],[f],[],[]),
    (p,f) => capture(p,[member(b)],[f],[],[{...f,entries:[b]}]),
    (p,f) => capture(p,[member(b)],[f],[],[fragment(b)]),
    (p,f) => capture(p,[member(b)],[{...f,entries:[b,a]}]),
    (p,f) => capture(p,[member(b)],[f],[{entry:b,reason:'too-large'}]),
    (p,f) => capture(p,[member(b)],[{...f,heapBases:[64,128]}])
  ]) {
    const proof = placementProof();
    capture(proof,[member(a)],[fragment(a)]);
    assert.throws(() => fail(proof,fragment(b)),/placement proof/);
    await assert.rejects(proof.report(),/incomplete/);
  }
  const proof = placementProof();
  proof.continuation(a,fragment(b));
  capture(proof,[member(a)],[fragment(a)]);
  await assert.rejects(proof.report(),/incomplete/);
});
