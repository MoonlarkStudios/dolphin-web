// SPDX-License-Identifier: GPL-2.0-or-later
// The word guard uses unsigned normalized addresses in both MEM1 views.
// Its signed form leaves bit 31 in the offset until the heap addition.
const view = [0x20,1,0x41,0x80,0x80,0x80,0x80,0x78,0x73,0x41,0xff,0xff,0xff,0xff,0x7b,
  0x71,0x22,3,0x41,0xfc,0xff,0xff,0x0b,0x4d];
const signedView = [0x20,1,0x41,0xff,0xff,0xff,0xff,0x7b,0x71,0x22,3,0x41,0xfc,0xff,0xff,0x8b,0x78,0x4c];
const reverse = [0x20,2,0x41,8,0x77,0x41,0xff,0x81,0xfc,7,0x71,0x20,2,0x41,8,0x78,
  0x41,0x80,0xfe,0x83,0x78,0x71,0x72,0x21,2];
const bias = [0x41,1,0x41,31,0x74,0x6a];
const equalAt = (bytes,start,pattern) => pattern.every((b,i) => b === bytes[start+i]);

// Match from a local.get 1 at a known instruction boundary. The retained
// module diagnostic can also recover the already linked heap immediate.
export function biasTemplate(code,start) {
  if (!equalAt(code,start,view)) return;
  const hint = start + view.length;
  const load = code[hint+1] === 0x7f;
  if (code[hint] !== 4 || (!load && (code[hint+1] !== 0x40 || !equalAt(code,hint+2,reverse)))) return;
  const heap = hint + 3 + (load ? 0 : reverse.length);
  const tail = load ? [0x20,3,0x6a,0x28,0,0] : [0x20,3,0x6a,0x20,2,0x36,0,0];
  if (code[heap-1] !== 0x41 || !equalAt(code,heap+5,tail)) return;
  return {hint,heap,end:heap+5+tail.length};
}

// Only the hint and the padded heap immediate move. Require complete
// equality everywhere else, including the store value reversal.
export function checkBiases(code,bytes,count,probe,order,relocs,offsets) {
  const sites = [];
  let r = 0;
  const next = () => relocs[order[r]];
  function moved(kind,offset) {
    if (next()?.kind !== kind || next().offset !== offset || offsets[r++] !== offset-bias.length)
      throw Error('Invalid signed MEM1 relocation');
  }
  for (let i = 0; i < code.length;) {
    if (code[i] === 0x20 && code[i+3] !== bytes[i+3]) {
      const edit = biasTemplate(code,i);
      if (!edit || !equalAt(bytes,i,signedView)) throw Error('Invalid signed MEM1 predicate');
      const {hint,heap,end} = edit;
      if (!equalAt(bytes,hint-bias.length,code.subarray(hint,heap+5)) ||
          !equalAt(bytes,heap+5-bias.length,bias) || !equalAt(bytes,heap+5,code.subarray(heap+5,end)))
        throw Error('Invalid signed MEM1 address');
      if (next()?.offset === hint) moved('hint',hint);
      moved('heap',heap);
      sites.push(i);
      i = end;
      continue;
    }
    if (code[i] !== bytes[i]) throw Error('Unexpected signed MEM1 edit');
    while (r < order.length && next().offset === i)
      if (offsets[r++] !== i) throw Error('Moved unrelated MEM1 relocation');
    ++i;
  }
  if (!count || sites.length !== count || sites[0] !== probe || r !== order.length || bytes.length !== code.length)
    throw Error('Incomplete signed MEM1 edits');
  return sites;
}

// Most passes only move sites in one direction. A shorter hot path
// followed by a larger cold path needs a more specific check.
// The colder arm grows between the heap base and the imported call.
// Verify the shift at both sites of every edited word, including the
// extra byte saved after a load when its trailing drop disappears.
export class WordSites {
  #saved = 0;
  #words = 0;
  #hint;
  #heap;

  accept(kind, delta) {
    if (this.#heap !== undefined) {
      const growth = this.#heap - delta;
      const beforeCall = delta - this.#saved;
      if (kind !== 'import' || growth < 3 || growth > 5 || ![4, 6].includes(beforeCall))
        return false;
      this.#saved += beforeCall === 6 ? 7 : 4;
      ++this.#words;
      this.#heap = undefined;
      return true;
    }
    if (this.#hint !== undefined && (kind !== 'heap' || this.#hint !== delta)) return false;
    if (delta === this.#saved) return true;
    if (kind === 'hint') this.#hint = delta;
    else if (kind === 'heap') {
      this.#hint = undefined;
      this.#heap = delta;
    } else return false;
    return delta > this.#saved;
  }

  complete(saved, words) {
    return this.#heap === undefined && this.#hint === undefined &&
      saved === this.#saved && words === this.#words;
  }
}

// All insertions in a fragment have the same width. The two signed
// immediates encode the minimum PC and span across at least six sparse
// entries. Each signed LEB needs between one and five bytes.
export function validEscapeGrowth(bytes, changed, escapes) {
  return [bytes, changed, escapes].every(Number.isSafeInteger) &&
    changed > 0 && escapes >= changed && escapes <= 64 * changed &&
    bytes >= 10 * escapes && bytes <= 18 * escapes;
}

// Compare every untouched byte and relocation with the original. Each
// edit inserts one unsigned PC range test between set 63 and br $L.
// The taken edge must skip exactly one label level to $D.
export function checkEscapes(code, bytes, escapes, probe, order, relocs, offsets) {
  const width = (bytes.length - code.length) / escapes;
  if (!Number.isInteger(width) || width < 10 || width > 18) throw Error('Invalid range width');
  let count = 0, site = 0, first;
  for (let at = 0; at < code.length; ++at) {
    let out = at + count * width;
    if (bytes[out] !== code[at]) {
      const branch = out + width - 2;
      if (++count > escapes || code[at - 2] !== 0x21 || code[at - 1] !== 63 ||
          code[at] !== 0x0c || !(code[at + 1] >= 1 && code[at + 1] <= 64) ||
          code[at + 2] !== 0x0b || bytes[out] !== 0x20 || bytes[out + 1] !== 56 ||
          bytes[branch - 1] !== 0x4b || bytes[branch] !== 0x0d ||
          bytes[branch + 1] + 1 !== code[at + 1] || bytes[out + width] !== code[at])
        throw Error('Invalid dispatch bypass');
      const sub = out + 2 + constantSize(bytes, out + 2);
      if (bytes[sub] !== 0x6b || sub + 1 + constantSize(bytes, sub + 1) !== branch - 1)
        throw Error('Invalid range constants');
      if (first === undefined) {
        if (probe !== branch) throw Error('Invalid escape probe');
        first = out;
      } else {
        for (let i = 0; i < width - 1; ++i)
          if (bytes[first + i] !== bytes[out + i]) throw Error('Inconsistent dispatch ranges');
      }
      out += width;
    }
    while (site < order.length && relocs[order[site]].offset === at)
      if (offsets[site++] !== out) throw Error('Invalid escape relocation');
  }
  if (site !== order.length || count !== escapes) throw Error('Incomplete dispatch bypass');
}

export function validEdgeSize(saved, edges, changed) {
  return [saved, edges, changed].every(Number.isSafeInteger) && changed > 0 &&
    edges >= changed && edges <= 63 * changed && saved >= 0 && saved <= 26 * edges;
}

// Read the byte width of a guest PC, including its i32.const opcode.
function constantSize(code, at) {
  if (code[at] === 0x41) {
    for (let n = 1; n <= 5; ++n) if (code[at + n] < 128) return n + 1;
  }
  throw Error('Missing edge PC');
}

// Each deferred compare saves five bytes. Inside an edit only the budget
// hint moves right, by the width of the PC constant in its new guard.
// Recover each taken edge as well so a diagnostic can count them all.
export class DeferredSites {
  #saved = 0;
  #branches = [];

  accept(kind, delta, original, code, at) {
    if (delta === this.#saved) return true;
    const width = this.#saved - delta;
    const old = at + delta;
    if (kind !== 'hint' || width < 2 || width > 6 ||
        original[old] !== 0x0d || original[old + 1] !== code[at + 1] ||
        code[at - 9] !== 0x37 || code[at - 8] !== 3 ||
        ![0x20,58,0x41,0,0x4c,0x0d].every((v,i) => code[at - 5 + i] === v)) return false;

    // The canonical field computation is 33..35 bytes long. The first
    // two instructions get the state pointer and a cached GPR.
    for (let length = 33; length <= 35; ++length) {
      const probe = at - 5 - length - 2;
      const start = probe - 2 - width;
      if (code[probe] !== 0x0d || !(code[probe + 1] < code[at + 1] - 2) ||
          code[probe + 2] !== 0x20 || code[probe + 3] !== 0 || code[probe + 4] !== 0x20 ||
          code[start - 3] !== 0x4a || code[start - 2] !== 0x20 || code[start - 1] !== 56 ||
          code[probe - 2] !== 0x46 || code[probe - 1] !== 0x71 ||
          constantSize(code,start) !== width) continue;
      // Match the exact PC and label to an existing forward transfer.
      for (let pos = old + 2; original[pos] === 0x20 && original[pos + 1] === 56;) {
        const size = constantSize(original,pos + 2);
        const branch = pos + size + 3;
        if (original[branch - 1] !== 0x46 || original[branch] !== 0x0d) return false;
        if (size === width && original[branch + 1] === code[probe + 1] &&
            code.subarray(start,start + width).every((v,i) => v === original[pos + 2 + i])) {
          this.#saved += 5;
          this.#branches.push(probe);
          return true;
        }
        pos = branch + 2;
      }
    }
    return false;
  }

  complete(saved, count, probe) {
    return saved === this.#saved && count === this.#branches.length && probe === this.#branches[0];
  }

  branches() {
    return this.#branches.slice();
  }
}

// The budget hint now names br_if 0 into the cold path. Its temporary
// displacement includes the PC constants that now follow the direct edges.
// Check each distinct hint against the new branch targets and the number of
// bytes used to materialize the alternate PC and the exhausted budget exit.
export class EdgeSites {
  #saved = 0;
  #edges = 0;
  #probe;

  accept(kind, delta, original, code, at) {
    if (delta === this.#saved) return true;
    const shift = delta - this.#saved;
    if (kind !== 'hint' || shift < 18 || shift > 26 || code[at] !== 0x0d ||
        code[at + 1] !== 0 || code[at + 2] !== 0x20 || code[at + 3] !== 57) return false;
    const invert = Number(code[at + 4] === 0x45);
    const probe = at + 4 + invert;
    const budget = original[at + delta + 1];
    if (code[probe] !== 0x0d || !(budget >= 3 && budget <= 65) ||
        !(code[probe + 1] >= 1 && code[probe + 1] < budget - 1)) return false;
    this.#probe ??= probe;
    let pos = probe + 2;
    const alternate = pos;
    let cold = 0, head = false;
    if (code[pos] === 0x41) {
      cold = constantSize(code, pos);
      pos += cold;
      if (code[pos++] !== 0x22 || code[pos++] !== 57 || code[pos++] !== 0x21 || code[pos++] !== 56)
        return false;
      if (code[pos] === 0x41) {
        if (code[pos + 1] || code[pos + 2] !== 0x21 || code[pos + 3] !== 63) return false;
        head = true;
        pos += 4;
      }
    }
    if (code[pos++] !== 0x0c) return false;
    const label = code[pos++];
    if (head ? label !== budget : !(label >= 1 && label < budget - 1 && label !== code[probe + 1]))
      return false;
    if (code[pos++] !== 0x0b) return false;
    const first = constantSize(code, pos);
    const second = constantSize(code, pos + first);
    if (cold) {
      // The alternate and its copy on budget expiry must name the same PC.
      const selected = invert ? pos : pos + first;
      if (cold !== (invert ? first : second)) return false;
      for (let i = 1; i < cold; ++i) if (code[alternate + i] !== code[selected + i]) return false;
    }
    pos += first + second;
    if (shift !== 14 + first + second ||
        code[pos++] !== 0x20 || code[pos++] !== 57 || code[pos++] !== 0x1b ||
        code[pos++] !== 0x22 || code[pos++] !== 57 || code[pos++] !== 0x21 || code[pos++] !== 56 ||
        code[pos++] !== 0x0c || code[pos++] !== budget || code[pos] !== 0x0b) return false;
    const hot = invert ? second : first;
    const saved = !cold ? shift - invert : (head ? 1 - cold : 10) + hot - invert;
    if (saved < 0) return false;
    this.#saved += saved;
    ++this.#edges;
    return true;
  }

  complete(saved, edges, probe) {
    return this.#saved === saved && this.#edges === edges && this.#probe === probe;
  }
}
