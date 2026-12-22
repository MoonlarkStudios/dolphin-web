// SPDX-License-Identifier: GPL-2.0-or-later
// Execute the exact speculative prefix in isolated memory. Its fallback
// returns zero immediately, exposing any premature state publication.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {installRam} from '../../test/rust-regions/expressions.js';
import {scalarEmitter} from '../../test/rust-regions/scalar-prefix.js';

const path = '../target/wasm32-unknown-unknown/release/examples/scalar_prefix.wasm';
const worker = new WebAssembly.Module(readFileSync(new URL(path,import.meta.url)));
const emit = scalarEmitter(worker);
const size = n => n < 128 ? [n] : [128|(n&127),...size(n>>>7)];
const ram = 65536, mem1 = 24 << 20, state = 1024;
const load = (t,b,d=0) => ((48<<26)|(t<<21)|(b<<16)|(d&65535))>>>0;
const mul = 0xec000072, add = 0xec40082a, sub = 0xec400828;
const pair = [load(0,3),load(1,4),mul,add];

function instance(words,combined = false) {
  const {heap,bytes} = scalarEmitter(worker,combined)(Uint32Array.from(words));
  installRam(bytes,heap,ram);
  const reload = [];
  for (let i=0;i<32;++i) reload.push(32,0,40,2,...size(20+4*i),33,8+i);
  const body = [2,71,127,33,125,...reload,...bytes,65,0,15,11,65,1,11];
  const code = [1,...size(body.length),...body];
  const module = Uint8Array.from([
    0,97,115,109,1,0,0,0, 1,6,1,96,1,127,1,127, 3,2,1,0,
    5,6,1,1,...size(385),...size(385),
    7,16,2,6,109,101,109,111,114,121,2,0,3,114,117,110,0,0,
    10,...size(code.length),...code
  ]);
  const {run,memory} = new WebAssembly.Instance(new WebAssembly.Module(module)).exports;
  const input = new DataView(memory.buffer,ram);
  const frame = new DataView(memory.buffer,state,4516);
  const raw = new Uint8Array(memory.buffer,state,frame.byteLength);
  return ({a = 0x80000000,b = 0x80000004,x = 1,y = 2,msr = 0x2032,exceptions = 0,
      fpscr = 0x00075000,lsqe = true,hit = true,setup} = {}) => {
    raw.fill(0x5a);
    const set = (offset,value) => frame.setUint32(offset,value,true);
    set(32,a);
    set(36,b);
    set(736,msr);
    set(740,fpscr);
    set(748,exceptions);
    set(4512,lsqe ? 0x80000000 : 0);
    input.setFloat32(0,x);
    input.setFloat32(4,y);
    setup?.(input);
    const before = raw.slice();
    assert.equal(run(state),Number(hit));
    if (!hit) assert.deepEqual(raw,before);
    return frame;
  };
}

function lanes(frame,r,expected) {
  for (const offset of [160,168]) assert.equal(frame.getFloat64(offset+16*r,true),expected);
}

test('promote each final single to both lanes and clear only FI/FR for multiply',() => {
  const run = instance(pair);
  for (const [x,y] of [[1,2],[-0,2],[-3,0],[0,-0],[1+2**-23,1-2**-23],[-1.5,2**-12]]) {
    const frame = run({x,y});
    const product = Math.fround(x*y);
    lanes(frame,0,product);
    lanes(frame,1,y);
    lanes(frame,2,Math.fround(product+y));
    assert.equal(frame.getUint32(740,true),0x15000);
  }
  const other = instance([...pair.slice(0,2),add,sub]);
  const frame = other({x:-0,y:0});
  lanes(frame,2,-0);
  assert.equal(frame.getUint32(740,true),0x75000);
});

test('every refused input leaves the whole state unchanged, including late failures',() => {
  const run = instance(pair);
  for (const msr of [0x32,0x2033,0x2002])
    run({msr,hit:false});
  for (const fpscr of [1,2,3]) run({fpscr,hit:false});
  run({exceptions:1,hit:false});
  run({lsqe:false,hit:false});
  for (const a of [0x7ffffffc,0xc0000000,0x80000001,0x81800000]) run({a,hit:false});
  for (const bits of [1,0x807fffff,0x7f800000,0xff800000,0x7fc01234,0xff800123])
    run({setup:v => v.setUint32(4,bits),hit:false});
  for (const fpscr of [0,4]) {
    for (const [x,y] of [[2**-126,1],[2**-126,1-2**-24],[2**-126,2**-126],
      [2**127,2],[1,2**127]]) run({x,y,fpscr,hit:false});
  }
});

test('both layouts accept masked FE modes and refuse enables, FEX and pending exceptions',() => {
  for (const combined of [false,true]) {
    const run = instance(pair,combined);
    for (const msr of [0x2132,0x2832,0x2932]) {
      const frame = run({msr,x:-0});
      lanes(frame,0,-0);
      for (const fpscr of [8,16,32,64,128,0x40000000]) run({msr,fpscr,hit:false});
      for (const exceptions of [1,8,32,128]) run({msr,exceptions,hit:false});
      run({msr,x:1,y:2**127,hit:false});
      run({msr,x:2**-126,y:1-2**-24,hit:false});
    }
  }
});

test('group alignment and bounds include the final byte at both MEM1 edges',() => {
  const run = instance([load(0,3,-1),load(1,3,3),mul,add]);
  run({a:0x80000001});
  run({a:0x80000000,hit:false});
  run({a:0x80000000+mem1-7,setup:v => {
    v.setFloat32(mem1-8,2);
    v.setFloat32(mem1-4,4);
  }});
  run({a:0x80000000+mem1-3,hit:false});
  run({a:0,hit:false});
});

test('refuse unsupported words and accept a complete 64-word group',() => {
  for (const words of [[],[...pair,0x4e800020],[...pair,mul+1],[...pair,0xec00003a],
    [...pair,0xd0030000],[...pair,0xc0030002],pair.slice(1),[...pair,...Array(61).fill(add)]])
    assert.equal(emit(Uint32Array.from(words)),null);
  const frame = instance([...pair,...Array(60).fill(add)])();
  lanes(frame,2,4);
});
