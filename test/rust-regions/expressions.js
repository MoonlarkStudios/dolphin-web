// SPDX-License-Identifier: GPL-2.0-or-later
// The Node oracle and the browser probe share a synchronous binder.
// Neither Wasm module has a pointer into Dolphin.

import {candidateCount, readBatch, stride} from './expression-packets.js';
import {confirmPaths} from './expression-paths.js';

const maxCode = 262144;
const u32 = n => Number.isInteger(n) && n >= 0 && n <= 0xffff_ffff;

// Preserve a five-byte signed immediate for the pinned assembler to rebase.
export function installRam(code, offset, ram) {
  code.set([128 | (ram & 127), 128 | (ram >>> 7 & 127), 128 | (ram >>> 14 & 127),
    128 | (ram >>> 21 & 127), (ram >> 28) & 127], offset);
  return {kind:'heap', form:'const', name:'ram_base', offset};
}

// Both diagnostic modules use one synchronous copy in each direction.
// A normal refusal is retryable. A protocol violation retires the instance.
export function transfer(module, namespace, output, name, arity, view, inactive = {}) {
  let current, read, result, failed = false;
  const wasm = new WebAssembly.Instance(module, {...inactive,[namespace]:{
    read(ptr, count) {
      if (!current || read || ptr <= 0 || count !== current.length) throw Error('Invalid expression read');
      const ArrayType = current instanceof Uint32Array ? Uint32Array : Uint8Array;
      new ArrayType(memory.buffer, ptr, count).set(current);
      read = true;
    },
    [output](ptr, count) {
      if (!read || !current || result || ptr <= 0 || count <= 0) throw Error('Invalid expression output');
      result = view(memory.buffer, ptr, count, current);
    }
  }}).exports;
  const {memory, [name]:run} = wasm;
  if (!(memory.buffer instanceof ArrayBuffer) || typeof run !== 'function' || run.length !== arity)
    throw Error('Invalid expression module');
  const size = memory.buffer.byteLength;
  return (input, ...args) => {
    if (current || failed) throw Error('Expression worker unavailable');
    current = input;
    read = false;
    try {
      const status = run(...args);
      if (!read || status !== Number(Boolean(result)) || memory.buffer.byteLength !== size)
        throw Error('Invalid expression result');
      return result ?? null;
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      current = result = undefined;
    }
  };
}

// Preserve duplicate hints and original relocation order. A padded
// immediate occupies all five bytes at its site.
export function spliceExpressions(fragment, edits) {
  const {code, relocs} = fragment;
  let size = code.length, last = 0;
  if (!edits.length || !Array.isArray(relocs)) return null;
  for (const {start, end, bytes} of edits) {
    if (!u32(start) || !u32(end) || !start || start < last || end <= start || end >= code.length ||
        !(bytes instanceof Uint8Array) || !bytes.length || bytes.length > 4096) return null;
    last = end;
    size += bytes.length - (end - start);
  }
  if (size > maxCode) return null;
  const updated = [];
  for (const r of relocs) {
    const offset = r.offset;
    const width = r.kind === 'hint' ? 1 : 5;
    if (!u32(offset) || !offset || offset + width > code.length) return null;
    let delta = 0;
    for (const edit of edits) {
      if (offset + width <= edit.start) break;
      if (offset < edit.end) return null;
      delta += edit.bytes.length - (edit.end - edit.start);
    }
    updated.push({...r, offset:offset + delta});
  }
  const out = new Uint8Array(size);
  let at = 0, from = 0;
  for (const {start, end, bytes} of edits) {
    out.set(code.subarray(from, start), at);
    at += start - from;
    out.set(bytes, at);
    at += bytes.length;
    from = end;
  }
  out.set(code.subarray(from), at);
  return {...fragment, code:out, relocs:updated};
}

function same(a, b) {
  if (!a || a.length !== b.length) return false;
  for (let i = 0; i < b.length; ++i) if (a[i] !== b[i]) return false;
  return true;
}

const wordList = value => Array.isArray(value) ||
  (value instanceof Uint32Array && value.buffer instanceof ArrayBuffer);

function sourceWords(input) {
  if (!wordList(input) || !input.length || input.length > 256) return null;
  for (const word of input) if (!u32(word)) return null;
  return new Uint32Array(input);
}

function session(key) {
  if (!key || Object.keys(key).length !== 4) return null;
  const {compilerVersion, codegenMask, layout, heapBases} = key;
  if (!Array.isArray(heapBases) || heapBases.length !== 2 ||
      ![compilerVersion, codegenMask, layout, ...heapBases].every(n => u32(n) && n) ||
      heapBases.some(base => base % 4)) return null;
  return [compilerVersion, codegenMask, layout, ...heapBases];
}

function complete(result, entry, end, hash) {
  const {ranges, continuations} = result;
  return result.entry === entry && result.hash === hash &&
    Array.isArray(ranges) && ranges.length === 1 && Array.isArray(ranges[0]) &&
    same(ranges[0], [entry, end]) && !result.reason && !result.codeChanged &&
    !result.resume && !result.budgetRefused && !result.oversize &&
    (continuations === undefined || (Array.isArray(continuations) && !continuations.length));
}

// Discovery order can differ from guest address order. The strict path
// reconstructs every source word from ANA1. With a separate snapshot,
// gaps and tails can remain unclaimed. Two distinct branches can also
// enter the same suffix. In that case verify every occurrence and require
// the two instruction sequences to end at the very same boundary.
function matchesPacket(packet, entry, entries, words, key, hash, source) {
  const headerWords = 8 + entries.length * 5;
  if (!(packet instanceof Uint32Array) || !(packet.buffer instanceof ArrayBuffer) ||
      packet.length > headerWords + 256 * 12 || (!source && packet.length !== headerWords + words.length * 12) ||
      (source && new Set(entries).size !== entries.length) ||
      !same(packet.subarray(0, 8), [0x31414e41, packet.length, entry, key[1], key[2],
        parseInt(hash.slice(8), 16), parseInt(hash.slice(0, 8), 16), entries.length])) return false;
  const ends = new Uint16Array(words.length);
  let at = 8;
  for (const pc of entries) {
    const count = packet[at + 4];
    const first = (pc - entry) / 4, end = first + count;
    if (packet[at] !== pc || packet[at + 3] >= 128 || !count || !u32(first) || end > words.length ||
        at + 5 + count * 12 > packet.length) return false;
    at += 5;
    for (let i = 0; i < count; ++i, at += 12) {
      const index = first + i;
      if (packet[at] !== pc + 4 * i || (ends[index] && (!source || ends[index] !== end)) ||
          words[index] !== packet[at + 1] || packet[at + 3] >= 4096) return false;
      ends[index] = end;
    }
  }
  return at === packet.length;
}

// Relocations are flat, bounded records in the pinned assembler.
function relocation(r, length) {
  if (!u32(r?.offset) || !r.offset || r.offset + (r.kind === 'hint' ? 1 : 5) > length) return false;
  const fields = Object.keys(r).length;
  switch (r.kind) {
    case 'hint': return fields === 3 && typeof r.likely === 'boolean';
    case 'call':
    case 'jump': return fields === 3 && u32(r.targetPc) && r.targetPc % 4 === 0;
    case 'dispatch': return fields === 2;
    case 'import': return fields === 3 && typeof r.name === 'string' && r.name.length > 0;
    case 'heap': return fields === 4 && ['ram_base', 'l1_base'].includes(r.name) &&
      ['offset', 'const'].includes(r.form);
    default: return false;
  }
}

function individual(slots, emit) {
  const edits = [];
  for (let i = 0; i < slots.length / stride; ++i) {
    const [pc, start, end, cycles, taken, next] = slots.subarray(i * stride);
    if (!start) continue;
    const bytes = emit(i, pc, cycles, taken, next);
    if (bytes) edits.push({pc, start, end, bytes});
  }
  return edits;
}

function agrees(edits, expected) {
  return edits.length === expected.length && edits.every(({pc, start, end, bytes, successor}, i) => {
    const other = expected[i];
    return pc === other.pc && start === other.start && end === other.end &&
      (successor === undefined ? same(bytes, other.bytes) : !same(bytes, other.bytes));
  });
}

export function expressionBinder(census, analysis, {identity, readWords, regionHash,
    batch = false, verify = false, source = false, paths = false, onBatch}) {
  if (![batch, verify, source, paths].every(flag => typeof flag === 'boolean') ||
      ((verify || source) && !batch) || (paths && !source) ||
      (onBatch !== undefined && typeof onBatch !== 'function')) throw Error('Invalid expression options');
  const scan = transfer(census, 'census', 'sites', 'expression_slots_v1', 1, (buffer, ptr, pairs) => {
    if (pairs % 3 || pairs > 3 * 64) throw Error('Invalid expression slots');
    return new Uint32Array(buffer, ptr, pairs * 2).slice();
  });
  const scanEdges = paths && transfer(census, 'census', 'sites', 'expression_edges_v1', 1,
    (buffer, ptr, pairs) => {
      if (pairs % 3 || pairs > 3 * 128) throw Error('Invalid expression edges');
      return new Uint32Array(buffer, ptr, pairs * 2).slice();
    });
  const emit = (!batch || verify) && transfer(analysis, 'analysis', 'publish',
    source ? 'expression_source_single_v1' : 'expression_v1', source ? 9 : 11,
    (buffer, ptr, bytes) => {
      if (bytes > 4096) throw Error('Invalid expression size');
      return new Uint8Array(buffer, ptr, bytes).slice();
    });
  const name = paths ? 'expression_paths_v1' : source ? 'expression_source_v1' : 'expression_batch_v1';
  const together = batch && transfer(analysis, 'analysis', 'publish', name, source ? 8 : 7,
    (buffer, ptr, length, input) => readBatch(buffer, ptr, length, input, paths));

  return fragmentBinder({identity, readWords, regionHash, source}, (fragment, analysisWords, words, args) => {
    const {code:bytes, entries:starts} = fragment;
    const slots = scan(bytes, bytes.length);
    const candidates = candidateCount(slots, starts, bytes.length);
    if (!candidates) return null;
    const one = (i, pc, cycles, taken, next) => emit(analysisWords, ...args, i, pc, cycles, taken, next);
    let edits;
    if (batch) {
      const input = new Uint32Array(analysisWords.length + slots.length + (source ? words.length : 0));
      input.set(analysisWords);
      input.set(slots, analysisWords.length);
      const batchArgs = [...args, starts.length];
      if (source) {
        input.set(words, analysisWords.length + slots.length);
        batchArgs.push(words.length);
      }
      edits = together(input, ...batchArgs) ?? [];
      if (paths) confirmPaths(scanEdges, bytes, slots, edits);
      onBatch?.({slots:starts.length, candidates, emitted:edits.length});
      if (verify) {
        const expected = individual(slots, source ? i => emit(input, ...batchArgs, i) : one);
        if (!agrees(edits, expected)) throw Error('Expression batch disagrees with individual compilation');
      }
    } else {
      edits = individual(slots, one);
    }
    const updated = spliceExpressions(fragment, edits);
    return updated ? {fragment:updated, edits} : null;
  });
}

// The original fragment is the binder's private copy. Take a separate
// snapshot for a changed batch result and recheck it at handoff, too.
export function finalOwner(input, original, out) {
  if (input === out) return {final:original, current:() => true};
  const {code,relocs} = out;
  const matches = (r,s) => Object.keys(r).length === Object.keys(s).length &&
    Object.keys(r).every(k => k === 'offset' || r[k] === s[k]);
  // Pinned integer locals, entry checks, and the entire depth-sensitive
  // return and budget trailer stay unchanged in the checked batch.
  if (!(code instanceof Uint8Array) || !(code.buffer instanceof ArrayBuffer) ||
      code.length > 262144 || code.length < 132 || code === input.code ||
      !same(original.code.subarray(0,56),code.subarray(0,56)) ||
      !same(original.code.subarray(-76),code.subarray(-76)) ||
      relocs.length !== original.relocs.length || !original.relocs.every((r,i) => {
        const s = relocs[i];
        return matches(r,s) && Number.isInteger(s.offset) && s.offset >= 19 &&
          s.offset + (r.kind === 'hint' ? 1 : 5) <= code.length &&
          original.code[r.offset] === code[s.offset] &&
          (r.kind !== 'dispatch' || s.offset === code.length-32);
      })) throw Error('Changed lowered frame or relocations');
  const final = {...original,code:code.slice(),relocs:relocs.map(r => ({...r}))};
  const current = () => out.entry === input.entry && out.layout === input.layout &&
    out.entries === input.entries && out.heapBases === input.heapBases && !out.cold &&
    out.code === code && same(code,final.code) && out.relocs === relocs &&
    relocs.length === final.relocs.length && final.relocs.every((r,i) =>
      matches(r,relocs[i]) && r.offset === relocs[i].offset);
  return {final,current};
}

// Only trusted local adapters see this private copy. Both direct jobs
// revalidate the live owner around the whole synchronous compilation.
export function fragmentBinder({identity, readWords, regionHash, source}, compileFragment) {
  // Called immediately after translation. Copy only the bounded views,
  // never the backing heap or a plan containing continuation callbacks.
  return function bind(result, input) {
    const {fragment, packet, entry, hash} = result ?? {};
    const words = sourceWords(input);
    if (!words || !fragment || !u32(entry) || entry % 4 ||
        typeof hash !== 'string' || !/^[0-9a-f]{16}$/.test(hash) || hash === '0000000000000000')
      return null;
    const end = entry + 4 * words.length;
    const key = session(identity());
    const {code, entries, relocs} = fragment;
    if (!key || !u32(end) || !complete(result, entry, end, hash) ||
        !(code instanceof Uint8Array) || !(code.buffer instanceof ArrayBuffer) ||
        !code.length || code.length > maxCode || !Array.isArray(entries) || entries[0] !== entry ||
        entries.length > 64 || !Array.isArray(relocs) || relocs.length > 16384 ||
        !matchesPacket(packet, entry, entries, words, key, hash, source) ||
        regionHash(pc => words[(pc - entry) / 4], [[entry, end]]) !== hash) return null;
    for (const r of relocs) if (!relocation(r, code.length)) return null;
    const starts = entries.slice(), bases = key.slice(3);
    const matches = f => f && Object.keys(f).length === 6 && f.entry === entry && f.layout === key[2] &&
      f.code === code && f.relocs === relocs && Array.isArray(f.entries) && same(f.entries, starts) &&
      Array.isArray(f.heapBases) && same(f.heapBases, bases);
    if (!matches(fragment)) return null;
    const bytes = new Uint8Array(code), analysisWords = new Uint32Array(packet);
    const records = relocs.slice(), sites = records.map(r => ({...r}));

    // claimEntries clones the record and can narrow its entry list.
    // Accept only an intact owner of this exact translation.
    function current(owner) {
      const live = readWords(entry, words.length);
      return same(session(identity()), key) && wordList(live) && same(live, words) &&
        result.fragment === fragment && result.packet === packet && complete(result, entry, end, hash) &&
        matches(fragment) && matches(owner) && same(code, bytes) && same(packet, analysisWords) &&
        relocs.length === sites.length && sites.every((site, i) => {
          const r = relocs[i], fields = Object.keys(site);
          return r === records[i] && Object.keys(r).length === fields.length && fields.every(k => r[k] === site[k]);
        });
    }

    return function compile(owner, lowered = owner) {
      if (!current(owner)) return null;
      const args = [entry, key[0], key[1], key[2], BigInt('0x' + hash), analysisWords.length];
      const input = {entry, entries:starts.slice(), layout:key[2], heapBases:bases.slice(), code:bytes, relocs:sites};
      // A multi-owner compiler can retain the live check until all of
      // its sibling fragments have finished compiling.
      const updated = compileFragment(input, analysisWords, words, args,
        () => finalOwner(owner, input, lowered), () => current(owner));
      return updated && current(owner) ? updated : null;
    };
  };
}

// The Node oracle also owns the async translation. Check that the same
// session supplied both the input words and the completed translation.
export function expressionCompiler(census, analysis, options) {
  const {translate, identity} = options;
  const bind = expressionBinder(census, analysis, options);
  return async input => {
    const words = sourceWords(input);
    if (!words) return null;
    const key = session(identity());
    if (!key) return null;
    const result = await translate(Array.from(words));
    if (!same(session(identity()), key)) return null;
    const compile = bind(result, words);
    return compile ? {fragment:result.fragment, compile} : null;
  };
}
