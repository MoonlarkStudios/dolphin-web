// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import test from 'node:test';
import {endianSelection} from './rust-regions/endian-routes.mjs';
import {biasEnvironment,gatherSchedule} from './rust-regions/gather-study.mjs';
import {biasTemplate,checkBiases} from './rust-regions/relocations.js';
import {biasInstructions} from './desktop/machine/bias-code.mjs';

test('signed MEM1 uses its own two probes and reversed timing arms',() => {
  const trials = gatherSchedule('8-11',1,'bias');
  assert.equal(trials.length,60);
  for (const scene of 'ABCDE') {
    const sequence = pass => trials.filter(t => t.scene === scene && t.pass === pass).map(t => t.id);
    assert.deepEqual(sequence(0),['P','H']);
    assert.deepEqual(sequence(1),sequence(2).reverse());
    assert.deepEqual(sequence(1).sort(),[...'ABCDN']);
  }
  for (const id of 'PHABCD') {
    const env = biasEnvironment({id,scene:'D'},['disc','state'],'profile',
      {BENCH_LANES:'C',BENCH_GATHER_STORE:'timing',BENCH_ENDIAN:'A'});
    const probe = 'PH'.includes(id);
    assert.equal(env.BENCH_PLACEMENT_BATCH,'1');
    assert.equal(env.BENCH_BIAS,id);
    assert.deepEqual(endianSelection(env),{id,probe,pair:probe ? 'hits' : 'timing',bias:true});
    for (const key of ['BENCH_ENDIAN','BENCH_LANES','BENCH_PUBLIC_PAIR','BENCH_GATHER_STORE'])
      assert.throws(() => endianSelection({...env,[key]:'B'}));
  }
});

test('the signed comparison audit checks the whole word template and both relocations',() => {
  const prefix = [0x20,1,0x41], mask = [0xff,0xff,0xff,0xff,0x7b,0x71,0x22,3,0x41,0xfc,0xff,0xff];
  const arm = [4,0x7f,0x41,0x80,0x80,0x80,0x90,0];
  const tail = [0x20,3,0x6a,0x28,0,0,0x05,0x10,0x80];
  const code = Uint8Array.of(1,...prefix,0x80,0x80,0x80,0x80,0x78,0x73,0x41,...mask,11,0x4d,...arm,...tail);
  const output = Uint8Array.of(1,...prefix,...mask,0x8b,0x78,0x4c,...arm,0x41,1,0x41,31,0x74,0x6a,...tail);
  const sites = [{kind:'heap',offset:28},{kind:'hint',offset:25},{kind:'import',offset:41}];
  const moved = [19,22,41];
  const verify = (a=code,b=output,relocs=sites,offsets=moved) =>
    checkBiases(a,b,1,1,[1,0,2],relocs,offsets);
  assert.deepEqual(biasTemplate(code,1),{hint:25,heap:28,end:39});
  assert.deepEqual(verify(),[1]);
  assert.deepEqual(checkBiases(code,output,1,1,[0,2],sites,[22,41]),[1]);
  for (let i = 0; i < code.length; ++i) {
    const a = code.slice(), b = output.slice();
    a[i] ^= 1;
    b[i] ^= 1;
    assert.throws(() => verify(a));
    assert.throws(() => verify(code,b));
  }
  for (const [i,value] of moved.entries())
    assert.throws(() => verify(code,output,sites,moved.with(i,value+1)));
  for (const i of [0,1])
    assert.throws(() => verify(code,output,sites.with(i,{...sites[i],kind:'import'})));
  assert.throws(() => verify(code,output,sites.with(2,{kind:'heap',offset:33})));
});

test('allocated XOR totals distinguish local sign evidence from unrelated operations',() => {
  const text = ['CST#7: v3 = -2147483648',' 1: gap ([rax|R|w32] = [constant:v3]) ()',
    'X64Xor32 [rax|R|w32] [rcx|R|w32]',' 2: gap () ()','X64Xor32 r1 r2',
    'X64Cmp32 r3 #-2122317828','X64Cmp32 r4 #25165820'].join('\n');
  assert.deepEqual(biasInstructions(text),{xor32:2,signXorLowerBound:1,unsignedLimits:1,signedLimits:1});
});
