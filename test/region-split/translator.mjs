// SPDX-License-Identifier: GPL-2.0-or-later
// The test-only native export appends a count, size and ordinary
// translation records to a successful logical record. Consume the complete
// packet synchronously, before Dolphin can reuse the thread-local buffer.
export function readSplit(heap, ptr, read) {
  const result = read(ptr);
  const logical = result.fragment;
  if (!logical) return result;
  const size = f => 24 + 4 * (f.entries.length + 3 * f.relocs.length + Math.ceil(f.code.length / 4));
  ptr += size(logical);
  const [count, words] = new Uint32Array(heap.buffer, ptr, 2);
  if (!count && !words) return result;
  if (count < 2 || count > logical.entries.length || count > 64)
    throw Error('Invalid region piece count');
  ptr += 8;
  const end = ptr + 4 * words;
  if (end > heap.byteLength) throw Error('Truncated region packet');
  const pieces = [];
  let next = 0;
  for (let i = 0; i < count; ++i) {
    if (ptr + 24 > end) throw Error('Truncated region header');
    const [, , length, entries, relocs] = new Uint32Array(heap.buffer, ptr, 6);
    if (!entries || entries > logical.entries.length || !length ||
        ptr + 24 + 4 * (entries + 3 * relocs + Math.ceil(length / 4)) > end)
      throw Error('Truncated region piece');
    const {fragment} = read(ptr);
    if (!fragment || !fragment.entries.length || fragment.entry !== fragment.entries[0] ||
        fragment.layout !== logical.layout || !fragment.code.length)
      throw Error('Invalid region piece');
    for (const entry of fragment.entries) {
      if (entry !== logical.entries[next++]) throw Error('Split changed entry ownership');
    }
    pieces.push(fragment);
    ptr += size(fragment);
  }
  if (ptr !== end) throw Error('Unexpected region packet size');
  if (next !== logical.entries.length) throw Error('Split lost entries');
  logical.pieces = pieces;
  return result;
}

// claimEntries can trim a fragment after translation. Preserve the
// original fallback in that case. Expanding before claiming would let a
// conflicting piece take ownership of another member's entries.
export function physicalBodies(claimed, stats, allow) {
  const bodies = [];
  for (const [index, fragment] of claimed.entries()) {
    if (!fragment.pieces) {
      bodies.push(fragment);
      continue;
    }
    // Don't clone unused alternatives into the assembly worker.
    const {pieces, ...body} = fragment;
    const {entries} = body;
    let next = 0;
    const intact = pieces.every(piece => piece.entries.every(entry => entry === entries[next++]));
    if (!intact || next !== entries.length) {
      if (stats) ++stats.trimmed;
      bodies.push(body);
      continue;
    }
    if (allow && !allow(index)) {
      bodies.push(body);
      continue;
    }
    if (stats) ++stats.expanded;
    bodies.push(...pieces);
  }
  if (stats) {
    stats.logical += claimed.length;
    stats.physical += bodies.length;
    stats.largestModule = Math.max(stats.largestModule, bodies.length);
  }
  return bodies;
}

export function replaceOnce(source, anchor, replacement) {
  if (source.split(anchor).length !== 2) throw Error('Unexpected split translator source');
  return source.replace(anchor, () => replacement);
}

// Use the pinned decoder for both logical and physical records. Only the
// probe worker and the CPU oracle load this in-memory module.
export function splitTranslator(source, target) {
  if (!Number.isInteger(target) || target < 0 || target > 96000)
    throw Error('Invalid split target');
  if (!target) return source;
  const call = 'p = m._DolphinWeb_AotTranslate(f.entry >>> 0, mask >>> 0, r, ranges.length, maxBlocks, hashLo >>> 0, hashHi >>> 0)';
  source = replaceOnce(source, call,
    call.slice(0, -1).replace('_AotTranslate(', '_AotTranslateSplitForTest(') + ', ' + target + ')');
  const status = '  const [status, entry, codeLength, entryCount, relocCount, layout] =';
  const split = `  return (${readSplit})(m.HEAPU8, p, read);
  function read(p) {
${status}`;
  source = replaceOnce(source, status, split);
  let end = '...(heapBases ? { heapBases } : {}) } };';
  // The package wraps the pinned return in a capture hook. Physical
  // pieces have no PPR1 trailer; never read one past a split record.
  if (source.includes('m.dolphinCaptureDirect')) {
    source = replaceOnce(source,
      '  m.dolphinCaptureDirect?.(m, f, result.fragment, at + 4 * Math.ceil(codeLength / 4));\n', '');
    end += '\n  return result;';
  }
  return replaceOnce(source, end, end + '\n  }');
}
