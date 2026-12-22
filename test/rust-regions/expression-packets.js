// SPDX-License-Identifier: GPL-2.0-or-later
// The slot directory always belongs to the original scanner. EXB1 and
// EXB2 can only select an ordered subset of the declared intervals.
export const stride = 6;

// Every scanner row is either an opaque PC with five zeros or an
// interval wholly inside this fragment, in original instruction order.
export function candidateCount(slots, starts, length) {
  if (!slots || slots.length !== stride * starts.length) return 0;
  let count = 0, last = 0;
  for (let i = 0; i < starts.length; ++i) {
    const [pc, start, end, cycles, taken, next] = slots.subarray(i * stride);
    if (pc !== starts[i]) return 0;
    if (!start) {
      if (end || cycles || taken || next) return 0;
      continue;
    }
    if (start <= last || end <= start || end >= length || cycles < 2 || cycles > 64 ||
        taken % 4 || (next !== 0xffffffff && next !== pc + 4 * cycles)) return 0;
    last = end;
    ++count;
  }
  return count;
}

// EXB2 extends each EXB1 record with a successor index and a byte offset
// into the payload. PCs and replacement intervals always come from the
// original scanner. A paired successor still has its own cold entry.
export function readBatch(buffer, ptr, length, input, paths) {
  if (length < 16 || length > 32768) throw Error('Invalid expression batch size');
  const data = new DataView(buffer, ptr, length);
  const word = offset => data.getUint32(offset, true);
  // A source snapshot can follow the rows. It cannot supply a slot.
  const count = word(8), slots = input.subarray(input[1], input[1] + stride * input[7]);
  const width = paths ? 20 : 12, pathCount = word(12);
  let cursor = 16 + count * width, last = -1, paired = 0;
  if (word(0) !== (paths ? 0x32425845 : 0x31425845) || word(4) !== length ||
      (paths ? pathCount >= count : pathCount !== 0) ||
      !count || count > slots.length / stride || cursor >= length)
    throw Error('Invalid expression batch header');
  const edits = [];
  for (let at = 16; edits.length < count; at += width) {
    const index = word(at), offset = word(at + 4), size = word(at + 8);
    if (index <= last || index >= slots.length / stride || !slots[index * stride + 1] || offset !== cursor ||
        !size || size > 4096 || size > length - cursor)
      throw Error('Invalid expression batch entry');
    const [pc, start, end, , taken, next] = slots.subarray(index * stride);
    const bytes = new Uint8Array(buffer, ptr + cursor, size).slice();
    const edit = {pc, start, end, bytes};
    if (paths) {
      const target = word(at + 12), inline = word(at + 16);
      if (target === 0xffffffff) {
        if (inline) throw Error('Invalid unpaired expression offset');
      } else {
        const slot = target * stride;
        const successor = slots[slot], cycles = slots[slot + 3];
        // The hot arm starts with the extra charge for the inlined block.
        const prefix = [0x04, 0x40, 0x20, 58, 0x41, cycles, 0x6b, 0x21, 58];
        if (target <= index || slot >= slots.length || !slots[slot + 1] || cycles > 8 ||
            (successor !== taken && successor !== next) || inline < 2 || inline + 7 >= size ||
            !prefix.every((byte, i) => byte === bytes[inline - 2 + i]))
          throw Error('Invalid expression successor');
        edit.successor = successor;
        edit.inline = inline;
        ++paired;
      }
    }
    edits.push(edit);
    cursor += size;
    last = index;
  }
  if (cursor !== length) throw Error('Trailing expression batch bytes');
  if (paired !== pathCount || (paired && edits.some(edit => edit.successor !== undefined &&
      !edits.some(other => other.pc === edit.successor)))) throw Error('Missing expression successor');
  return edits;
}
