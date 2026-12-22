// SPDX-License-Identifier: GPL-2.0-or-later
// Diagnostic only. Keep source snapshots local to the optimizer, between
// primary translation and claimEntries (which preserves the code object).
const mem1 = 0x8000_0000;
const u32 = n => Number.isInteger(n) && n >= 0 && n <= 0xffff_ffff;
const same = (a, b) => a != null && a.length === b?.length && a.every((n, i) => n === b[i]);
const partial = r => r.continuations?.length || r.resume || r.budgetRefused || r.oversize;

function rangeEnd({entry, ranges, hash}) {
  if (!Array.isArray(ranges) || ranges.length !== 1 ||
      !Array.isArray(ranges[0]) || ranges[0].length !== 2 ||
      typeof hash !== 'string' || !/^[0-9a-f]{16}$/.test(hash) || hash === '0000000000000000')
    return null;
  const [start, end] = ranges[0];
  if (!u32(entry) || entry !== start || entry % 4 || entry < mem1 ||
      !u32(end) || end % 4 || end > mem1 + (24 << 20) ||
      end <= entry || end - entry > 4096 * 4) return null;
  return end;
}

// Aligned atomic loads observe one word at a time. Compare independent
// copies byte for byte, including after the classifier returns.
export function copyWords(buffer, ram, entry, end) {
  if (ram + end - mem1 > buffer.byteLength) return null;
  const source = new Uint32Array(buffer, ram + entry - mem1, (end - entry) / 4);
  const words = new Uint32Array(source.length);
  const bytes = new DataView(words.buffer);
  for (let i = 0; i < words.length; ++i) {
    words[i] = Atomics.load(source, i);
    words[i] = bytes.getUint32(i * 4, false);
  }
  return words;
}

export function createSourceSnapshot(core, {coreAotKeyParts, coreHeapBases, regionHash}, classify) {
  const primary = new WeakMap();
  let session;

  function identity() {
    const {compilerVersion, codegenMask} = coreAotKeyParts(core);
    const layout = core._DolphinWeb_AotLayoutHash() >>> 0;
    if (!u32(compilerVersion) || !compilerVersion || !u32(codegenMask) || !layout)
      throw Error('Invalid translation identity');
    const ptr = core._malloc(16) >>> 0;
    if (!ptr) throw Error('Missing state layout');
    try {
      core._DolphinWeb_JitStateLayout(ptr);
      const stateLayout = Array.from(new Uint32Array(core.HEAPU8.buffer, ptr, 4));
      return {compilerVersion, codegenMask, layout, stateLayout};
    } finally {
      core._free(ptr);
    }
  }

  function current(fragment) {
    if (!core._DolphinWeb_AotRamReady()) return false;
    const {compilerVersion, codegenMask, layout, stateLayout} = identity();
    const bases = coreHeapBases(core);
    if (!Array.isArray(bases) || bases.length !== 2 || !bases.every(n => u32(n) && n && !(n % 4)) ||
        !same(bases, fragment.heapBases) || fragment.layout !== layout) return false;
    const key = [compilerVersion, codegenMask, layout, ...stateLayout, ...bases];
    const buffer = core.HEAPU8.buffer;
    session ??= {buffer, key};
    return buffer === session.buffer && same(key, session.key);
  }

  function capture(plan, result) {
    const f = result.fragment;
    if (!plan || !f.code.length || result.reason || result.codeChanged ||
        result.entry !== plan.entry || f.entry !== plan.entry ||
        (result.continuations !== undefined && !Array.isArray(result.continuations))) return 13;
    if (partial(result)) return 11;
    const end = rangeEnd(plan);
    if (!end) return 12;
    const {entry, hash} = plan;
    if (!Array.isArray(f.entries) || !f.entries.includes(entry) ||
        new Set(f.entries).size !== f.entries.length ||
        !f.entries.every(n => u32(n) && n >= entry && n < end && n % 4 === 0) || !current(f)) return 13;
    const words = copyWords(session.buffer, f.heapBases[0], entry, end);
    if (!words || regionHash(at => words[(at - entry) / 4], [[entry, end]]) !== hash) return 13;
    return {plan, result, entry, end, hash, words, entries:f.entries.slice()};
  }

  function remember(plan, result) {
    const code = result?.fragment?.code;
    // Reusing one code object for two primaries is ambiguous.
    if (code instanceof Uint8Array) primary.set(code, primary.has(code) ? 13 : capture(plan, result));
  }

  function category(owner) {
    const saved = primary.get(owner?.code);
    if (!saved) return 0;
    if (typeof saved === 'number') return saved;
    const {plan, result, entry, end, hash, words, entries} = saved;
    const original = result.fragment;
    if (!original || !Array.isArray(owner.entries) || result.reason) return 13;
    if (partial(result) || !same(entries, owner.entries)) return 11;
    if (plan.entry !== entry || plan.hash !== hash || rangeEnd(plan) !== end ||
        result.codeChanged || result.entry !== entry || original.entry !== entry ||
        original.code !== owner.code || !same(entries, original.entries) ||
        owner.entry !== entry || owner.layout !== original.layout ||
        !same(original.heapBases, owner.heapBases) || !current(owner)) return 13;
    const read = () => copyWords(session.buffer, owner.heapBases[0], entry, end);
    const fresh = read();
    if (!same(words, fresh)) return 13;
    let bin;
    try {
      bin = classify(entry, fresh);
    } catch {
      throw Error('Source classifier failed');
    }
    if (!Number.isInteger(bin) || bin < 1 || bin > 10 || (bin === 1 && words.length !== 4))
      throw Error('Invalid source category');
    if (!same(words, fresh) || !current(owner) || !same(words, read())) return 13;
    return bin === 1 && !same([entry, entry + 8], entries) ? 14 : bin;
  }

  function reportIdentity() {
    const info = identity();
    const {compilerVersion, codegenMask, layout, stateLayout} = info;
    const key = [compilerVersion, codegenMask, layout, ...stateLayout, ...coreHeapBases(core)];
    if (!session || !core._DolphinWeb_AotRamReady() ||
        session.buffer !== core.HEAPU8.buffer || !same(session.key, key))
      throw Error('Changed translation session');
    return info;
  }
  return {remember, category, identity:reportIdentity};
}
