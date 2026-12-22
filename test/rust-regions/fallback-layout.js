// SPDX-License-Identifier: GPL-2.0-or-later
// Only for pre-assembly comparisons of the pinned original and paired_split.
// Keep every public entry, cache key and table slot on the original owner.
const zero = [128, 128, 128, 128, 0];
const call = [0x20, 0, 0x12, ...zero];
const cpp = [9, 3, 0x7f, 2, 0x7e, 1, 0x7c, 1, 0x7f, 32, 0x7f, 16, 0x7c, 3, 0x7f, 4, 0x7b];
const rust = [5, 58, 0x7f, 4, 0x7b, 3, 0x7f, 32, 0x7b, 30, 0x7f];
const flush = [0x20, 0, 0x20, 56, 0x36, 2, 0, 0x20, 0, 0x20, 56, 0x36, 2, 4,
  0x20, 0, 0x20, 58, 0x36, 2, 0xf0, 5];
const miss = [...flush, 0x20, 63, 0x20, 0, 0x28, 2, 0xa0, 0x91, 5,
  0x41, 0, 0x47, 0x71, 4, 0x40, 0x41, 3, 0x0f, 0x0b];
const exit = [...miss, ...call, 0x0b, 0x0b, ...flush, 0x41, 0, 0x0b];

function matches(code, at, bytes) {
  return at >= 0 && bytes.every((byte, i) => code[at + i] === byte);
}

// Locate only BuildRegionFragment's dispatch miss. In particular, don't
// redirect direct jumps, guest calls or nested return and budget statuses.
export function dispatch(f) {
  if (!(f?.code instanceof Uint8Array) || !Array.isArray(f.relocs) ||
      f.cold !== undefined || !matches(f.code, 0, cpp) ||
      ![2, 3].includes(f.code[17]) || f.code[18] !== 0x7f) return null;
  const at = f.code.length - exit.length;
  if (at < 19 || !matches(f.code, at, exit)) return null;
  let selected = null;
  for (const r of f.relocs) {
    if (r?.kind === 'dispatch') {
      if (selected || r.offset !== at + miss.length + 3 || Object.keys(r).length !== 2) return null;
      selected = r;
    } else if (!Number.isInteger(r?.offset) || r.offset < 19 || r.kind === 'cold' ||
               r.offset + (r.kind === 'hint' ? 1 : 5) > at) return null;
  }
  return selected;
}

export function splitDispatch(f) {
  const site = dispatch(f);
  if (!site) return null;
  const cold = {code:Uint8Array.of(0, ...call, 0x0b), relocs:[{kind:'dispatch', offset:4}]};
  const relocs = f.relocs.map(r => r === site ? {kind:'cold', offset:r.offset} : r);
  return {...f, relocs, cold};
}

// Keep indices fixed. Rust uses no locals at 4..6 or 40..55, so their
// original C++ i64/f64 types are safe. Local 65 and above are Rust-only.
// Reset shared i32 and v128 slots at handoff to match a new call frame,
// including after a successful self-return followed by a guard failure.
const locals = [11, ...cpp.slice(1), 3, 0x7f, 32, 0x7b, 30, 0x7f];
function reset() {
  const bytes = [0x41, 0];
  for (let i = 1; i <= 64; ++i) {
    if (i <= 3 || (i >= 7 && i <= 39) || (i >= 56 && i <= 58) || i >= 63)
      bytes.push(i === 64 ? 0x21 : 0x22, i);
  }
  // v128.const 0, tee 59..61, set 62
  return [...bytes, 0xfd, 12, ...new Uint8Array(16), 0x22, 59, 0x22, 60, 0x22, 61, 0x21, 62];
}
const handoff = [0x0b, ...reset()]; // end $repeat, then enter original at function depth

// The input comes directly from pairedBinder(..., {split:true}). The
// unchanged prefix is the compiler's identity witness before RAM binding.
export function combinePaired(result) {
  const {fragment, prefix, hot, cold, interpreted, fallback} = result ?? {};
  const sibling = fragment?.cold;
  if (!dispatch(sibling) || sibling.code[17] !== 2 ||
      Object.keys(sibling).length !== 2 || !(prefix instanceof Uint8Array) ||
      !(fragment.code instanceof Uint8Array) || !Array.isArray(fragment.relocs) ||
      ![hot, cold, interpreted, fallback].every(Number.isInteger)) return null;
  const {code:publicCode, relocs:sites, cold:privateBody, ...owner} = fragment;
  const cut = prefix.length - publicCode.length;
  const stop = publicCode.length - call.length - 3;
  if (cut <= 0 || fallback - cut < 19 || interpreted < fallback - cut ||
      interpreted >= fallback || fallback >= sibling.code.length - exit.length ||
      !matches(sibling.code, fallback - cut, prefix.subarray(0, cut)) ||
      !matches(publicCode, 0, [...rust, 3, 0x40, 2, 0x40]) ||
      hot !== cold + 1 || !matches(publicCode, cold, [5, 0x0b]) || hot >= stop ||
      !matches(publicCode, stop - 7, [4, 0x40, 0x41, 3, 0x0f, 0x0b, 0x0b,
        ...call, 0x0b, 0, 0x0b])) return null;

  const publicShift = locals.length - rust.length;
  const privateShift = stop + publicShift + handoff.length - 19;
  const length = privateBody.code.length + privateShift;
  if (length > 262144) return null;
  const relocs = [];
  let heap, tail;
  for (const site of sites) {
    const offset = site?.offset;
    if (!Number.isInteger(offset) || offset <= rust.length) return null;
    if (site.kind === 'cold') {
      if (tail || offset !== stop + 3 || Object.keys(site).length !== 2) return null;
      tail = true;
      continue;
    }
    if (offset + 5 > cold) return null;
    if (site.kind === 'heap') {
      if (heap || site.name !== 'ram_base' || site.form !== 'const' ||
          publicCode[offset - 1] !== 0x41 || !matches(prefix, cut + offset, zero)) return null;
      heap = offset;
    } else if (site.kind !== 'import' || site.name !== 'fp' ||
               !matches(publicCode, offset - 1, [0x10, ...zero])) return null;
    relocs.push({...site, offset:offset + publicShift});
  }
  if (!heap || !tail || !publicCode.every((v,i) =>
    (i >= heap && i < heap + 5) || v === prefix[cut + i])) return null;
  for (const site of privateBody.relocs)
    relocs.push({...site, offset:site.offset + privateShift});

  const code = new Uint8Array(length);
  code.set(locals);
  code.set(publicCode.subarray(rust.length, stop), locals.length);
  code.set(handoff, stop + publicShift);
  code.set(privateBody.code.subarray(19), privateShift + 19);
  return {...result, fragment:{...owner, code, relocs}, hot:hot + publicShift, cold:cold + publicShift,
    fallback:fallback + privateShift, interpreted:interpreted + privateShift};
}
