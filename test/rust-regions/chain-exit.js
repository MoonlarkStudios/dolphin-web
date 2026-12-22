// SPDX-License-Identifier: GPL-2.0-or-later
// The absolute addresses refer to one specific linked core. Never persist.
const hex = bytes => Array.from(bytes, b => b.toString(16).padStart(2,'0')).join('');
const digest = async bytes => hex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
const keys = ['hit', 'miss', 'refused'];

export function chainDifference(before, after) {
  return Object.fromEntries(keys.map(k => {
    const a = before?.[k], b = after?.[k];
    if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b) || a < 0 || b < a)
      throw Error('Invalid chain sample');
    return [k, b - a];
  }));
}

export async function bindChain(core, mode, compiler, {body, helper, library, slot}) {
  const memory = core.HEAPU8.buffer;
  if (!['control','timing','hits'].includes(mode) || !(memory instanceof SharedArrayBuffer) ||
      memory.byteLength !== 24576 * 65536 || core._DolphinWeb_RegionChainHelper() !== slot ||
      typeof core._DolphinWeb_AotAnalysisForTest !== 'function' ||
      WebAssembly.Module.imports(compiler).length)
    throw Error('Incompatible chain core');
  const source = Uint8Array.from(body);
  if (source.length !== 1488 || await digest(source) !== helper)
    throw Error('Changed chain helper');
  const {exports:rust} = new WebAssembly.Instance(compiler, {});
  new Uint8Array(rust.memory.buffer, rust.input_ptr(), source.length).set(source);
  // Installed stubs may use the counters until core teardown.
  const probe = mode === 'hits' ? core._malloc(24) >>> 0 : 0;
  if (mode === 'hits' && (!probe || probe % 8 || probe + 24 > memory.byteLength))
    throw Error('Missing chain counters');
  const counters = probe && new BigUint64Array(memory, probe, 3);
  if (counters) counters.fill(0n);
  function snapshot() {
    if (!counters) throw Error('Only probe runs count exits');
    return Object.fromEntries(keys.map((name, i) => [name, Number(Atomics.load(counters, i))]));
  }

  const bodies = new Map(), records = [];
  let bytes = 0, added = 0;
  function emit(original, chain) {
    const expected = [1,1,127,32,0,16,chain,34,1,4,64,32,0,32,1,19,0,0,11,65,0,11];
    if (!Number.isInteger(chain) || chain < 0 || chain > 16 || original.length !== expected.length ||
        expected.some((b, i) => original[i] !== b)) throw Error('Unexpected chain stub');
    if (!bodies.has(chain)) {
      let replacement = Uint8Array.from(original);
      if (mode !== 'control') {
        const n = rust.emit(chain, probe);
        if (n <= original.length || n > 512) throw Error('Chain emitter declined');
        replacement = new Uint8Array(rust.memory.buffer, rust.output_ptr(), n).slice();
      }
      bodies.set(chain, replacement);
    }
    return bodies.get(chain);
  }

  function record(stub, size, growth) {
    if (!Number.isSafeInteger(size) || size <= 0 || !Number.isSafeInteger(growth) ||
        (mode === 'control' ? growth !== 0 : growth < 1)) throw Error('Invalid chain accounting');
    records.push(stub);
    bytes += size;
    added += growth;
  }

  async function report() {
    if (!records.length) throw Error('No chain modules');
    const packed = new Uint8Array(records.reduce((n, a) => n + 2 + a.length, 0));
    let at = 0;
    for (const a of records) {
      packed[at++] = a.length & 255;
      packed[at++] = a.length >>> 8;
      packed.set(a, at);
      at += a.length;
    }
    return {core:library, helper, stub:await digest(packed), mode, modules:records.length, bytes, added};
  }
  return {emit, record, report, snapshot};
}
