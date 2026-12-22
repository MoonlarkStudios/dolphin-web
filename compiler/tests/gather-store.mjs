// SPDX-License-Identifier: GPL-2.0-or-later
// Execute the emitted store wrappers against a synthetic system. The linked
// oracle separately checks the real layouts and Dolphin's burst behavior.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

const path = '../target/wasm32-unknown-unknown/release/examples/gather_store.wasm';
const module = new WebAssembly.Module(readFileSync(new URL(path, import.meta.url)));
assert.deepEqual(WebAssembly.Module.imports(module), []);
const {memory, output_ptr, emit} = new WebAssembly.Instance(module).exports;
const size = n => n < 128 ? [n] : [128 | (n & 127), ...size(n >>> 7)];
const section = (id, bytes) => [id, ...size(bytes.length), ...bytes];

// The two absolute system slots fit within 1500 pages. Only a few pages
// are touched. All state, pipe data and counters belong to this fixture.
const initial = 1500, maximum = 24576;
const heap = new WebAssembly.Memory({initial,maximum,shared:true});
const bytes = new Uint8Array(heap.buffer), words = new Uint32Array(heap.buffer);
const probe = 256, counts = new BigUint64Array(heap.buffer,probe,9);
const port = 0xcc008000, impl = 1 << 20, mmu = impl+2452512;
const state = impl+2367984, base = impl+2098912, bat = mmu+131160+4*(port >>> 17);
const pipe = bytes.subarray(base-1,base+40);
const pointer = (state+12)/4;

function compile(link, width, mode, index, write) {
  const n = emit(link,width,index,mode,mode <= 1 ? probe : 0);
  assert.ok(n > 0 && n <= 1024);
  const body = new Uint8Array(memory.buffer,output_ptr(),n);
  // Include unused imports to catch a hardcoded helper index.
  const imports = [index+2, 0,1,109,2,3,...size(initial),...size(maximum)];
  for (let i = 0; i < index; ++i) imports.push(0,1,120,0,0);
  imports.push(0,1,119,0,0);
  const wrapper = new WebAssembly.Module(Uint8Array.from([
    0,97,115,109,1,0,0,0,
    ...section(1,[1,96,3,127,127,127,0]), ...section(2,imports),
    ...section(3,[1,0]), ...section(7,[1,1,115,0,index+1]),
    ...section(10,[1,...size(n),...body]),
  ]));
  const x = () => assert.fail('Unexpected store import');
  return new WebAssembly.Instance(wrapper, {'':{m:heap,w:write,x}}).exports.s;
}

function exercise({link,slot,stats,index}, width, mode) {
  const marked = mode <= 1;
  let calls, before, advance;
  // Simulate a helper with observable pointer effects but no data stores.
  // A wrapper must delegate before making any changes itself.
  const store = compile(link,width,mode,index,(s,a,v) => {
    assert.equal(words[pointer],before);
    assert.ok(pipe.every(byte => byte === 0xa5));
    calls.push([s >>> 0,a >>> 0,v >>> 0]);
    words[pointer] += advance;
  });

  function check({offset=1,addr=port,value=0xde1d1a11,arg=state,
    eligible=false,delta=0,override=null} = {}) {
    const hot = eligible && (mode === 1 || mode === 2);
    calls = [];
    advance = delta;
    pipe.fill(0xa5);
    counts.fill(0xffffffffn); // require carries into the upper word
    for (const [at,n] of [
      [slot,impl],[slot+12,1],[stats,0],[mmu,slot],[impl+2099424,slot],
      [mmu+8,state],[mmu+12,state],[state+736,16],[state+84252,8],[state+84256,8],
      [state+16,base],[state+12,base+offset],[bat,0x0c000007],
    ]) words[at/4] = n;
    if (override) words[override[0]/4] = override[1];
    before = words[pointer];
    store(arg,addr,value);
    assert.deepEqual(calls,hot ? [] : [[arg,addr,value]]);
    assert.equal(words[pointer],before+delta);

    // DataView defaults to big endian. Compare the entire guarded span
    // so a widened store or writes on a refusal cannot pass unnoticed.
    const expected = new Uint8Array(pipe.length).fill(0xa5);
    if (hot) {
      const view = new DataView(expected.buffer);
      if (width === 1) view.setUint8(offset+1,value);
      if (width === 2) view.setUint16(offset+1,value);
      if (width === 4) view.setUint32(offset+1,value);
    }
    assert.deepEqual(pipe,expected);
    const bins = [true,addr === port,(addr & 4095)+width > 4096,
      delta === width,delta === width-32,delta === 0,eligible,
      eligible && delta !== width,override?.[0] === stats];
    assert.deepEqual([...counts],bins.map(hit => 0xffffffffn+BigInt(marked && hit)));
  }

  for (const value of [0,0x12345678,0xff0180fe,0xffffffff])
    check({value,eligible:true,delta:width});
  check({offset:31-width,eligible:true,delta:width,override:[bat,0x0c000001]});
  // An exact fill and a spill must both reach Dolphin.
  check({offset:32-width,delta:width-32});
  if (width > 1) check({offset:33-width,delta:width-32});
  check({offset:-1});
  check({addr:port+1,delta:width}); // alias handled by the original helper
  check({addr:port+4096-width});
  check({addr:port+4095});
  check({addr:0x0c008000});
  check({arg:state+32});
  check({arg:0xffffffff});
  for (const override of [
    [stats,1],[slot+12,2],[slot,0],[slot,0xffffffff],[mmu,0],[impl+2099424,0],
    [mmu+8,0xffffffff],[mmu+12,0],[state+736,0],[state+84256,16],
    [bat,0x0c000000],[bat,0x0c020001],[state+16,base+1],[state+12,0xffffffff],
  ]) check({override});
  // The observation-only mode should surface a faulty prediction even
  // when the original helper reports an otherwise plausible burst.
  if (mode === 0) check({eligible:true,delta:width-32});
}

for (const layout of [
  {link:1,slot:97795792,stats:6605728,index:0},
  {link:2,slot:95436512,stats:5861088,index:15},
]) for (const width of [1,2,4]) for (const mode of [0,1,2,3])
  exercise(layout,width,mode);
console.log('Checked synthetic gather appends, refusals, bursts and store counters');
