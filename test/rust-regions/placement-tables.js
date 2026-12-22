// SPDX-License-Identifier: GPL-2.0-or-later
// Dolphin's two estimate tables are linked read-only data. The interpreter
// and inline Wasm both use all 32 (base, decrement) pairs. They have no
// entry in the fragment heap relocation list. Only touch a second copy of
// the diagnostic input, never an assembled fragment or its primary proof.

const check = ok => { if (!ok) throw Error('Unverified placement table'); };

// SHA-256 of the little-endian i32 pairs in Dolphin Common/FloatUtils.cpp.
const fres = '901a2ce99f4a30a883da456629dcac7f9a1650d884aa92ce13b80800c1146eda';
const frsqrte = 'c2a969c735c0d79a21cd55497c86baa819ffd4c526e760eb8cfb38a73320c41b';

function constant(bits) {
  let n = BigInt.asIntN(64,bits);
  const bytes = [0x42];
  while (n < -64n || n > 63n) {
    bytes.push(Number(n & 127n) | 128);
    n >>= 7n;
  }
  return [...bytes,Number(n & 127n)];
}

// Match the index calculation, table add, local and both loads emitted
// by EmitApproximateReciprocalLane and the reciprocal-square-root path.
function table(shift,local,middle,sha256) {
  return {sha256,prefix:[0x20,2,0x41,shift,0x76,0x41,3,0x74,0x41],
    suffix:[0x6a,0x21,local,...middle,0x20,local,0x28,2,0,0x20,local,0x28,2,4,0x20,2,0x41,
      0xff,shift === 10 ? 7 : 15,0x71,0x6c],sites:0};
}

export function placementTables(heap) {
  const specs = [table(10,7,[0x20,4,...constant(1n<<63n),0x83,...constant(0x7fdn<<52n),
    0x20,4,...constant(0x7ffn<<52n),0x83,0x7d,0x84],fres),table(11,3,[],frsqrte)];

  function copy(bytes,length) {
    let result;
    const code = bytes.subarray(bytes.length-length);
    for (let at = code.indexOf(0x76,4); at >= 0; at = code.indexOf(0x76,at+1)) {
      const spec = specs[code[at-1]-10];
      if (!spec || !spec.prefix.every((v,k) => code[at-4+k] === v)) continue;
      const begin = at+5;
      let end = begin, value = 0, scale = 1;
      while (end < code.length && end-begin < 5) {
        const byte = code[end++];
        value += (byte & 127)*scale;
        if (byte < 128) break;
        scale *= 128;
      }
      if (!spec.suffix.every((v,k) => code[end+k] === v)) continue;
      check(code[end-1] < 64 && value >= scale/2 && value <= 0x7fffffff && value % 4 === 0);
      spec.address ??= value;
      check(spec.address === value);
      ++spec.sites;
      result ??= bytes.slice();
      // Keep the width, opcode, index shift and all load operands intact.
      const offset = bytes.length-length;
      result.fill(128,offset+begin,offset+end-1);
      result[offset+end-1] = 0;
    }
    return result;
  }

  async function verify() {
    for (const {address,sites,sha256} of specs) {
      if (!sites) continue;
      const memory = heap();
      check(address+256 <= memory.length);
      const bytes = new Uint8Array(memory.subarray(address,address+256));
      const hash = new Uint8Array(await crypto.subtle.digest('SHA-256',bytes));
      check(Array.from(hash,b => b.toString(16).padStart(2,'0')).join('') === sha256);
    }
    return {fres:specs[0].sites,frsqrte:specs[1].sites};
  }
  return {copy,verify};
}
