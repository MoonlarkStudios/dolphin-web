// SPDX-License-Identifier: GPL-2.0-or-later
// Only the diagnostic counts proven forward branches between two actual
// replacements. Each taken branch increments one mutually exclusive bin.
export const pathCounters = Object.freeze(['independent', 'reuse', 'overwrite', 'both', 'update']);

function classify(read, overwritten, updated) {
  if (updated !== ((read & overwritten) >>> 0)) throw Error('Inconsistent expression path masks');
  if (updated) return 'update';
  if (read && overwritten) return 'both';
  return read ? 'reuse' : overwritten ? 'overwrite' : 'independent';
}

// The control-flow proof uses original instruction offsets and indices.
function visitEdges(rows, count, code, visit) {
  if (!(rows instanceof Uint32Array) || rows.length % 6 || rows.length > count * 12)
    throw Error('Invalid expression path table');
  let last = 0;
  const seen = new Set();
  for (let i = 0; i < rows.length; i += 6) {
    const [from, to, offset, read, overwritten, updated] = rows.subarray(i, i + 6);
    if (from >= to || to >= count || offset <= last || code[offset] !== 0x0d ||
        code[offset + 1] !== to - from - 1 || seen.has(64 * from + to))
      throw Error('Invalid expression edge');
    seen.add(64 * from + to);
    last = offset;
    visit(from, to, offset, classify(read, overwritten, updated));
  }
}

// Slots describe the computed NPC. The separate scanner must also see
// the ungated branch in the original shell after the budget check.
export function confirmPaths(scan, code, slots, edits) {
  const pairs = new Map();
  for (const {pc, successor} of edits) if (successor !== undefined) pairs.set(pc, successor);
  if (!pairs.size) return;
  const edges = scan(code, code.length);
  if (!edges) throw Error('Missing expression edges');
  visitEdges(edges, slots.length / 6, code, (from, to, offset, name) => {
    const a = from * 6, b = to * 6;
    if (!slots[a + 1] || !slots[b + 1] || offset <= slots[a + 2] || offset + 2 > slots[b + 1])
      throw Error('Invalid expression transfer');
    if (name !== 'independent' && pairs.get(slots[a]) === slots[b]) pairs.delete(slots[a]);
  });
  if (pairs.size) throw Error('Unproven expression path');
}

// Keep an edge only if both entries have generated code.
export function pathSites({entries, code}, {fragment, edits}, rows) {
  const changed = new Map(edits.map(e => [e.pc, e]));
  const sites = [];
  let at = 0, delta = 0;
  visitEdges(rows, entries.length, code, (from, to, offset, name) => {
    const source = changed.get(entries[from]), target = changed.get(entries[to]);
    if (!source || !target) return;
    while (at < edits.length && edits[at].end <= offset) {
      const edit = edits[at++];
      delta += edit.bytes.length - (edit.end - edit.start);
    }
    const moved = offset + delta;
    if (edits[at - 1] !== source || offset + 2 > target.start || offset + 2 > edits[at].start ||
        fragment.code[moved] !== 0x0d || fragment.code[moved + 1] !== code[offset + 1])
      throw Error('Expression edge moved outside its block');
    sites.push({offset:moved, name});
  });
  return sites;
}
