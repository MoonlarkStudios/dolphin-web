// SPDX-License-Identifier: GPL-2.0-or-later
// Exercise the release emitter with no linked player or symbol file.
// A separate linked test authenticates the complete RegionChainNext body.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

const path = '../target/wasm32-unknown-unknown/release/examples/chain_stub.wasm';
const module = new WebAssembly.Module(readFileSync(new URL(path, import.meta.url)));
assert.deepEqual(WebAssembly.Module.imports(module), []);
const {memory:workspace, input_ptr, output_ptr, emit} = new WebAssembly.Instance(module).exports;
const input = new Uint8Array(workspace.buffer, input_ptr(), 1488);
const output = new Uint8Array(workspace.buffer, output_ptr(), 512);
assert.ok(input.byteOffset + input.length <= output.byteOffset ||
  output.byteOffset + output.length <= input.byteOffset);

// Recreate just the cut points and label depths. Use a single synthetic
// cache slot. All addresses refer to a fresh, one-page shared memory.
const enabled = 24, budget = 32, hit = 40, refused = 48;
const slot = 256, state = 512, probe = 16384;
function resolver() {
  const bytes = new Uint8Array(1488).fill(1); // nop
  function increment(end, address) {
    const expr = [65,address, 65,address, 43,3,0, 68,0,0,0,0,0,0,240,63, 160, 57,3,0];
    bytes.set(expr, end-expr.length);
  }
  bytes.set([1,11,127, 65,enabled, 254,18,0,0, 33,2]); // atomic.load8_u
  bytes.set([2,64, 32,2,69,13,0, 32,0,40,2,4,65,0,76],22);
  bytes.set([4,64],38); // expired signed budget
  increment(66,budget);
  bytes.set([65,0,15,11, 2,64],66); // return 0, end if, block $miss
  bytes.set([
    32,0,40,2,8,34,3,69,13,0, // no slot
    32,3,40,2,0,32,0,40,2,0,71,13,0, // stale PC
    32,3,40,2,8,32,0,40,2,12,71,13,0, // stale epoch
    32,0,40,2,16,13,1 // mode refusal
  ],72);
  increment(329,hit);
  bytes.set([32,3,40,2,4,15,11,35,0],329); // handle, end $miss, discarded global.get
  bytes.set([32,8,15,11,65,0,26],1455); // end $refused, i32.const 0, drop
  increment(1485,refused);
  bytes.set([65,0,11],1485);
  return bytes;
}

const valid = resolver();
input.set(valid);
for (const [chain, address] of [[17,0],[0xffffffff,0],[0,1],[0,12],[0,0xfffffff0]])
  assert.equal(emit(chain,address),0);
for (const cut of [1,22,38,68,334,336,1458,1487]) {
  input[cut] ^= 1;
  assert.equal(emit(0,0),0);
  input.set(valid);
}

const size = n => n < 128 ? [n] : [128 | (n & 127), ...size(n >>> 7)];
const section = (id, bytes) => [id, ...size(bytes.length), ...bytes];
function compile(chain, address) {
  const n = emit(chain,address);
  assert.ok(n > 0 && n <= output.length);
  const stub = output.slice(0,n);
  // Import exactly 'chain' unused functions before the resolver. Table
  // index zero is null, so an unchecked transfer to handle zero traps.
  const imports = [chain+3, 0,1,109,2,3,1,1, 0,1,116,1,112,0,2];
  for (let i = 0; i < chain; ++i) imports.push(0,1,120,0,0);
  imports.push(0,1,99,0,0);
  // The callee echoes the chosen status and records the state pointer.
  const callee = [0, 65,56,32,0,54,2,0, 32,0,40,2,20,11];
  return new WebAssembly.Module(Uint8Array.from([
    0,97,115,109,1,0,0,0,
    ...section(1,[1,96,1,127,1,127]), ...section(2,imports),
    ...section(3,[2,0,0]), ...section(7,[1,1,102,0,chain+1]),
    ...section(9,[1,0,65,1,11,1,chain+2]),
    ...section(10,[2,...size(n),...stub,callee.length,...callee])
  ]));
}

function exercise(chain, address) {
  const m = new WebAssembly.Memory({initial:1, maximum:1, shared:true});
  const t = new WebAssembly.Table({element:'anyfunc',initial:2});
  const words = new Int32Array(m.buffer);
  const stats = new Float64Array(m.buffer, budget, 3);
  const counts = new BigUint64Array(m.buffer,probe,3);
  let calls, result;
  const c = ptr => {
    assert.equal(ptr,state);
    ++calls;
    return result;
  };
  const x = () => assert.fail('Called the wrong import');
  const {f} = new WebAssembly.Instance(compile(chain,address), {'':{m,t,c,x}}).exports;
  function check({on=1, remaining=1, base=slot, pc=16, epoch=1, mode=0,
    handle=1, status=3, delegate, transfer=true, charged=hit} = {}) {
    calls = 0;
    result = delegate;
    words.fill(0);
    Atomics.store(new Uint8Array(m.buffer),enabled,on);
    words.set([pc,handle,epoch], slot/4);
    words.set([16,remaining,base,1,mode,status], state/4);
    assert.equal(f(state),transfer ? status : 0);
    assert.equal(calls,Number(delegate !== undefined));
    assert.equal(words[56/4],transfer ? state : 0);
    assert.deepEqual([...stats],[budget,hit,refused].map(key => Number(key === charged)));
    const bin = transfer ? Number(delegate !== undefined) : 2;
    assert.deepEqual([...counts],[0,1,2].map(i => BigInt(!!address && i === bin)));
    assert.deepEqual([...new BigUint64Array(m.buffer,0,3)], [0n,0n,0n]);
  }
  for (const status of [0,1,2,3]) {
    check({status});
    check({status, pc:20, delegate:1, charged:null});
  }
  check({handle:0, transfer:false});
  check({base:0, delegate:0, charged:null, transfer:false});
  check({epoch:2, delegate:0, charged:null, transfer:false});
  check({on:0, charged:refused, transfer:false});
  check({mode:1, charged:refused, transfer:false});
  for (const remaining of [0,-1,-2147483648])
    check({remaining, charged:budget, transfer:false});
}

// The largest legal probe address is an unsigned memory immediate. Only
// validate it here, since the mock intentionally allocates a single page.
compile(16,0xffffffe8);
for (const index of [0,16]) for (const address of [0,probe]) exercise(index,address);
console.log('Checked synthetic chain dispatch and probe outcomes');
