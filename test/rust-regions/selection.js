// SPDX-License-Identifier: GPL-2.0-or-later
// Attribute each original candidate entry exactly once. An edit changes
// its own bytes and moves every later insertion site by the same delta.
export const selectionCounters = Object.freeze(['activations', 'other', 'secondary',
  'partial', 'large', 'range', 'unavailable', 'coverage', 'binding', 'trimmed', 'refused', 'emitted']);

export function selectionSites(reason, edits = []) {
  const bin = selectionCounters.indexOf(reason);
  if (bin < 2 || reason === 'emitted' || (edits.length && reason !== 'refused'))
    throw Error('Invalid block selection class');
  let next = 0, delta = 0, end = 0, last = 0;
  return {
    classify(offset, raw) {
      const edit = edits[next];
      if (!Number.isSafeInteger(offset) || offset <= last || !Number.isInteger(raw) || raw < 0 ||
          raw > 9 || offset < end || (edit && edit.start < offset))
        throw Error('Inconsistent block selection site');
      last = offset;
      const at = offset + delta;
      if (edit?.start === offset) {
        if (raw < 4 || !Number.isSafeInteger(edit.end) || edit.end <= edit.start ||
            !(edit.bytes instanceof Uint8Array) || !edit.bytes.length) throw Error('Unexpected block edit');
        ++next;
        end = edit.end;
        delta += edit.bytes.length - (edit.end - edit.start);
        return [at, selectionCounters.indexOf('emitted')];
      }
      return [at, raw === 0 ? 0 : raw < 4 ? 1 : bin];
    },
    complete() {
      if (next !== edits.length) throw Error('Uncounted block replacement');
    }
  };
}
