// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import test from 'node:test';
import {checkpointSource} from './desktop/machine/checkpoint-source.mjs';

const mem1 = 0x80000000, size = 24 << 20, prefix = 37;
const entry = mem1 + 64, start = mem1 + 192, last = mem1 + size - 4;
const anchor = Array.from({length:8}, (_,i) => [entry + 4*i, 0x80706050 + i]);
const words = [0x11223344, 0x88776655, 0, 0xffeeddcc, 0xffffffff, 0x12345678, 9];
const tail = [last, 0x80000001];
const samples = [{entry,ops:anchor}, {ops:[tail,anchor[3]]}, {ops:null}];
const group = [
  {entries:[start,start+24,start+8,start+16],
    ops:[0,6,2,4,6].map(i => [start + 4*i, words[i]])},
  {entries:[last],ops:[tail]}
];

// Use an unaligned payload prefix and asymmetric words to check the
// byte offset and byte order independently of the guest alignment.
function payload() {
  const data = Buffer.alloc(prefix + size + 16);
  for (const [pc,w] of [...anchor,tail]) data.writeUInt32BE(w,prefix + (pc-mem1));
  words.forEach((w,i) => data.writeUInt32BE(w,prefix + (start-mem1) + 4*i));
  return data;
}

function reject(data,bodies = samples,owners = group) {
  assert.throws(() => checkpointSource(data,bodies,owners), /Unverified checkpoint source/);
}

test('recovers three separated gaps in address order and checks shared occurrences once per PC', () => {
  assert.deepEqual(checkpointSource(payload(),samples,group), {
    matched:9, gaps:3, ranges:[words,[tail[1]]]
  });
});

test('requires a complete unique anchor and a full MEM1 window around it', () => {
  const data = payload(), offset = prefix + (entry-mem1);
  reject(data,[{entry,ops:anchor.slice(0,7)}]);
  reject(data.subarray(prefix+1));
  reject(data.subarray(0,prefix+size-1));
  data[offset+7] ^= 1;
  reject(data);
  data[offset+7] ^= 1;
  data.copy(data,offset+1024,offset,offset+32);
  reject(data);
});

test('checks samples outside the group and rejects conflicting words, aliases and invalid PCs', () => {
  const data = payload();
  for (const op of [
    [entry,anchor[0][1]+1], [entry,-1], [last,0x100000000],
    [mem1-4,0], [entry+2,0x60508070], [last+4,0], [entry+0x40000000,anchor[0][1]]
  ]) reject(data,[...samples,{ops:[op]}]);
  reject(data,[{entry,ops:anchor},{ops:[[start+4,0]]}]);
});

test('checks every requested occurrence and bounds each owner to 256 aligned MEM1 words', () => {
  const data = payload();
  const owner = (ops,first = start) => ({entries:[first],ops});
  const head = [start,words[0]];
  for (const invalid of [
    owner([]), owner([[start+8,words[2]]]), owner([head,[start,0]]),
    owner([head,[start-4,0]]), owner([head,[start+1,0x22334488]]),
    owner([head,[start+256*4,0]]), owner([tail,[last+4,0]],last),
    owner([[start+0x40000000,words[0]]],start+0x40000000)
  ]) reject(data,samples,[invalid]);
  const result = checkpointSource(data,samples,[owner([head,[start+255*4,0]])]);
  assert.equal(result.ranges[0].length,256);
  assert.equal(result.gaps,254);
});
