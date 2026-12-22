// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {relocateTransfers} from './rust-regions/transfer-probe.js';

const pc = 0x8000_0100, lr = pc+12, target = pc+128;
const charge = [0x20,57,0x21,56,0x20,58,0x41,1,0x6b,0x22,58,0x41,0,0x4c,0x0d];

// Synthetic scanner output. Grow the prefix before a direct call by five
// bytes, then shrink the prefix before the linked register branch by 13.
// Each budget hint must anchor its own suffix, including the closing end.
function fixture(redispatch = true) {
  const code = new Uint8Array(170).fill(1);
  code.set(charge,36);
  code[51] = 3;
  code.set([0x12,0x80,0x80,0x80,0x80,0],54);
  code.set([0x10,0x80,0x80,0x80,0x80,0],64);
  code[72] = 0x20;
  code[80] = code[84] = 0x41;
  if (redispatch) code[92] = 0x41;
  code[100] = 0x0b;
  code.set(charge,132);
  code.set([2,0x41,0,0x21,63,0x0c,1,0x0b],147);
  const relocs = [
    {kind:'hint',offset:50,likely:false},
    {kind:'jump',offset:55,targetPc:target},
    {kind:'call',offset:65,targetPc:target},
    {kind:'hint',offset:110,likely:true},
    {kind:'hint',offset:146,likely:false}
  ];
  const prior = {entry:pc,entries:[pc,lr],heapBases:[2048,512],layout:1,code,relocs};
  const next = new Uint8Array(162).fill(1);
  next.set(code.subarray(36,101),41);
  next.set(code.subarray(132,155),124);
  const final = {...prior,code:next,relocs:relocs.map((r,i) => ({...r,offset:[55,60,70,112,138][i]}))};
  const ranges = Uint32Array.of(
    24,pc,50,1,54,0x148a0,64,target,72,lr,80,0,84,36,redispatch ? 92 : 0,100,
    116,lr,146,2,152,0,0,0,0,0,0,0,0,132,0,154
  );
  return {prior,final,ranges,targets:new Set(prior.entries)};
}

const recover = ({prior,final,ranges,targets}) => relocateTransfers(prior,final,ranges,targets);

test('relocates both transfer kinds independently and binds locality to final claims', () => {
  for (const local of [false,true]) for (const redispatch of [false,true]) {
    const f = fixture(redispatch);
    if (local) f.targets.add(target);
    const snapshot = structuredClone(f);
    assert.deepEqual(recover(f),[
      {kind:'direct',pc,target,lr,local,budget:55,cap:59,invoke:69,depth:0x148a0,
        propagate:77,mismatch:85,resume:89,redispatch:redispatch ? 97 : 0},
      {kind:'indirect',pc:lr,budget:138,branch:144}
    ]);
    assert.deepEqual(f,snapshot);
  }
});

function rejects(...changes) {
  for (const change of changes) {
    const f = fixture();
    change(f);
    assert.throws(() => recover(f),/transfer/i,change.toString());
  }
}

test('rejects changed claim identity, malformed records, duplicates and out-of-order suffixes', () => {
  rejects(
    f => f.final.entry += 4,
    f => f.final.entries = f.prior.entries.slice(),
    f => f.final.heapBases = f.prior.heapBases.slice(),
    f => ++f.final.layout,
    f => f.final.cold = {},
    f => f.ranges = Array.from(f.ranges),
    f => f.ranges = f.ranges.slice(1),
    f => f.ranges = new Uint32Array(),
    f => f.ranges = new Uint32Array(65*16),
    f => f.ranges[17] = pc,
    f => f.ranges[17] = lr+4,
    f => { f.ranges[1] = lr; f.ranges[17] = pc; },
    f => f.ranges[16] = f.ranges[15],
    f => f.ranges[13] = f.ranges[2],
    f => f.ranges[15] = f.ranges[14],
    f => f.ranges[31] = f.prior.code.length,
    f => f.ranges[11] = 1,
    f => f.ranges[21] = 1,
    f => ++f.ranges[5],
    f => ++f.ranges[9],
    f => f.ranges[7] += 4,
    f => f.ranges[10] = f.ranges[12]
  );
});

test('requires the complete suffix, unique budget hints and unchanged relocation metadata', () => {
  rejects(
    ...[18,41,54,55,59,61,69,77,85,89,97,105,124,138,142,144,146].map(at => f => f.final.code[at] ^= 1),
    f => f.prior.code[100] = f.final.code[105] = 1,
    f => f.prior.code[150] = f.final.code[142] = 1,
    f => f.final.relocs.pop(),
    f => f.final.relocs.reverse(),
    f => f.final.relocs[1].targetPc += 4,
    f => f.final.relocs[2].kind = 'jump',
    f => f.final.relocs[3].likely = false,
    f => f.final.relocs[4].offset = f.final.code.length,
    f => f.prior.relocs[0].likely = f.final.relocs[0].likely = true,
    f => { for (const body of [f.prior,f.final]) body.relocs.push({...body.relocs[4]}); },
    f => { for (const body of [f.prior,f.final]) body.relocs.push({...body.relocs[4],likely:true}); },
    f => { for (const body of [f.prior,f.final]) body.relocs.push({...body.relocs[2]}); },
    f => ++f.final.relocs[0].offset,
    f => ++f.final.relocs[1].offset,
    f => f.final.relocs[2].offset = 114,
    f => f.final.relocs[3].offset = 140
  );
});
