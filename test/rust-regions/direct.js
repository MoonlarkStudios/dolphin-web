// SPDX-License-Identifier: GPL-2.0-or-later
// Region ABI for CPU comparisons only. The host verifies the source range,
// instruction words and both claimed entries against the pinned translator.
// The compiler cannot read emulator state, even during publication.
const layouts = new Map([[136773632, 86467364], [2284257280, 2527247686]]);
const headerBytes = 24;
const maxBytes = headerBytes + 512;
const u32 = n => Number.isInteger(n) && n >= 0 && n <= 0xffff_ffff;

export function unpackFragment(bytes, entry, layout, targetPc) {
  if (bytes.length <= headerBytes || bytes.length > maxBytes) throw Error('Invalid Rust fragment size');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  const field = i => view.getUint32(i * 4, true);
  if (field(0) !== 0x31465244 || field(1) !== layout || field(2) !== entry || field(3) !== targetPc)
    throw Error('Mismatched Rust fragment header');
  const code = bytes.slice(headerBytes);
  const dispatch = field(4), jump = field(5);
  for (const at of [dispatch, jump]) {
    if (!at || at + 5 > code.length || code[at - 1] !== 0x12 || code[at] !== 0x80 ||
        code[at+1] !== 0x80 || code[at+2] !== 0x80 || code[at+3] !== 0x80 || code[at+4] !== 0)
      throw Error('Invalid Rust fragment tail call');
  }
  if (dispatch + 5 >= jump || jump + 6 !== code.length || code.at(-1) !== 0x0b)
    throw Error('Invalid Rust fragment layout');
  return {entry, entries:[entry, entry + 8], layout, code, relocs:[
    {offset:dispatch, kind:'dispatch'}, {offset:jump, kind:'jump', targetPc}
  ]};
}

export function directCompiler(module) {
  let active = false, failed = false, packet;
  const imports = WebAssembly.Module.imports(module);
  if (imports.length !== 1 || imports[0].module !== 'compiler' ||
      imports[0].name !== 'publish' || imports[0].kind !== 'function')
    throw Error('Unexpected Rust compiler imports');
  function publish(at, length) {
    if (!active || packet || !u32(at) || !at || !u32(length) || length <= headerBytes || length > maxBytes ||
        at + length > memory.buffer.byteLength)
      throw Error('Invalid Rust fragment publication');
    packet = new Uint8Array(memory.buffer, at, length).slice();
  }
  const {memory, fragment_v1:emit} = new WebAssembly.Instance(module, {compiler:{publish}}).exports;
  if (!(memory?.buffer instanceof ArrayBuffer) || typeof emit !== 'function' || emit.length !== 7)
    throw Error('Invalid Rust fragment adapter');
  const size = memory.buffer.byteLength;
  return ({entry, words, layout, optimized, compilerVersion, codegenMask}) => {
    if (failed || active) throw Error('Rust fragment compiler unavailable');
    if (!u32(entry) || entry % 4 || entry > 0xffff_ffef || !u32(layout) ||
        compilerVersion !== 37 || layouts.get(codegenMask) !== layout ||
        typeof optimized !== 'boolean' || !(Array.isArray(words) || words instanceof Uint32Array) ||
        words.length !== 4) return null;
    const [a, bc, b, jump] = words;
    if (![a, bc, b, jump].every(u32)) return null;
    const target = entry + 12 + ((jump << 6) >> 6);
    active = true;
    try {
      const accepted = emit(entry, a, bc, b, jump, layout, Number(optimized));
      if (accepted !== Number(Boolean(packet)) || memory.buffer.byteLength !== size)
        throw Error('Inconsistent Rust fragment response');
      return packet ? unpackFragment(packet, entry, layout, target) : null;
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      active = false;
      packet = undefined;
    }
  };
}
