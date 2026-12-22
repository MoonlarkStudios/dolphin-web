// SPDX-License-Identifier: GPL-2.0-or-later
// Offline check of the assembled module, independent of the relocation lists.
import {isDeepStrictEqual as same} from 'node:util';
import {readRegion,readSites} from '../desktop/machine/fallback-census.mjs';

function check(ok,phase = 'link') {
  if (!ok) throw Error('Return module failed at '+phase);
}

// readRegion has validated all section boundaries. Keep the entire public
// interface, including the exported warm-up table and its element vector.
// Only the declaration and code sections may grow by a private function.
function publicSections(bytes,count) {
  let at = 8;
  function uint() {
    let n = 0;
    for (let shift = 0; shift <= 28; shift += 7) {
      const byte = bytes[at++];
      n |= (byte & 127) << shift;
      if (byte < 128) return n >>> 0;
    }
    throw Error('Invalid section length');
  }
  const sections = [];
  while (at < bytes.length) {
    const id = bytes[at++], size = uint(), end = at+size;
    if (id === 3) {
      // Every local function uses type zero, (i32) -> i32.
      check(uint() === count && end-at === count && bytes.subarray(at,end).every(b => b === 0));
    } else if (id !== 0 && id !== 10) {
      sections.push([id,bytes.subarray(at,end)]);
    }
    at = end;
  }
  return sections;
}

// Retain the call sequence across all labels, including helper calls and
// the common exit. Each block object is local to one readSites walk.
function calls(module,index) {
  const {code,hints} = module.bodies.get(index), ordered = [];
  const {blocks} = readSites(code,module.imports,hints,false,undefined,(block,target,tail) =>
    ordered.push({block,target,tail}));
  check(blocks.length > 0);
  return {labels:blocks.length,ordered:ordered.map(({block,target,tail}) =>
    ({ordinal:blocks.indexOf(block),target,tail}))};
}

function paddedCall(index) {
  return Uint8Array.of(16,128 | index & 127,128 | index >>> 7 & 127,
    128 | index >>> 14 & 127,128 | index >>> 21 & 127,index >>> 28);
}

// The ordinary call is the sole changed operand in the copy control.
// The first differing byte need not be the first byte of a padded LEB.
function checkRedirect(before,after,from,to) {
  const oldCall = paddedCall(from), newCall = paddedCall(to);
  const at = before.findIndex((b,i) => b !== after[i])-oldCall.findIndex((b,i) => b !== newCall[i]);
  check(at >= 0 && same(before.subarray(at,at+oldCall.length),oldCall));
  const expected = before.slice();
  expected.set(newCall,at);
  check(same(after,expected));
}

function verifyPrivateLink(originalBytes,candidateBytes,{caller,callee,ordinal,mode}) {
  check(originalBytes instanceof Uint8Array && candidateBytes instanceof Uint8Array &&
    (mode === 'copy' || mode === 'budget'));
  const before = new Uint8Array(originalBytes), after = new Uint8Array(candidateBytes);
  const original = readRegion(before), candidate = readRegion(after);
  const first = original.inner+2, privateIndex = original.imports.length+original.bodies.size;
  check(candidate.bodies.size === original.bodies.size+1 &&
    same(original.imports,candidate.imports) && same(original.entries,candidate.entries) &&
    same(publicSections(before,original.bodies.size),publicSections(after,candidate.bodies.size)));
  check([caller,callee,ordinal].every(n => Number.isSafeInteger(n) && n >= 0) &&
    caller !== callee && first+caller < privateIndex && first+callee < privateIndex);
  const callerIndex = first+caller, publicIndex = first+callee;
  const name = original.names.get(callerIndex);
  check(/^r[0-9a-f]{8}_f[0-9a-f]{8}$/.test(name) &&
    candidate.names.get(privateIndex) === name.replace('_f','_return_'));
  for (const [index,body] of original.bodies) {
    check(original.names.get(index) === candidate.names.get(index));
    if (index !== callerIndex) check(same(body,candidate.bodies.get(index)));
  }

  const expected = calls(original,callerIndex);
  const pair = expected.ordered.filter(c => c.ordinal === ordinal && c.target === publicIndex);
  check(ordinal < expected.labels && pair.length === 2 && pair[0].tail && !pair[1].tail);
  pair[1].target = privateIndex;
  check(same(expected,calls(candidate,callerIndex)));
  const calleeCalls = calls(original,publicIndex);
  check(calleeCalls.labels === 1 && same(calleeCalls,calls(candidate,privateIndex)));

  const from = original.bodies.get(callerIndex), to = candidate.bodies.get(callerIndex);
  const calleeBody = original.bodies.get(publicIndex), clone = candidate.bodies.get(privateIndex);
  if (mode === 'copy') {
    check(same(calleeBody,clone) && same(from.hints,to.hints));
    checkRedirect(from.code,to.code,publicIndex,privateIndex);
  } else {
    // The replay separately strips the verified insertions and checks the
    // exact bytes and hint positions against the copy arm.
    for (const [a,b] of [[from,to],[calleeBody,clone]])
      check(a.code.length < b.code.length && same([...a.hints.values()],[...b.hints.values()]));
  }
  return {publicIndex,privateIndex,callerIndex};
}

// Compare the two linked arms, after all import, call and heap fixups.
// Offsets refer to the copy, before inserting the new instructions.
export function verifyInsertions(copy,budget,edits) {
  const source = copy.code, actual = budget.code;
  let from = 0, shift = 0;
  for (const [at,bytes] of edits) {
    check(Number.isSafeInteger(at) && at > from && at < source.length && bytes.length,'interval');
    check(same(source.subarray(from,at),actual.subarray(from+shift,at+shift)) &&
      same(actual.subarray(at+shift,at+shift+bytes.length),bytes),'insertions');
    shift += bytes.length;
    from = at;
  }
  check(same(source.subarray(from),actual.subarray(from+shift)),'suffix');
  const hints = new Map();
  for (const [at,likely] of copy.hints) {
    let offset = at;
    for (const [start,bytes] of edits) if (at >= start) offset += bytes.length;
    hints.set(offset,likely);
  }
  check(same(hints,budget.hints),'hints');
}

export function verifyReturnGroup(original,copy,budget,edge,edits) {
  const indices = verifyPrivateLink(original,copy,{...edge,mode:'copy'});
  check(same(indices,verifyPrivateLink(original,budget,{...edge,mode:'budget'})),'slots');
  const before = readRegion(copy), after = readRegion(budget);
  const {callerIndex,privateIndex} = indices;
  verifyInsertions(before.bodies.get(callerIndex),after.bodies.get(callerIndex),
    [[edits.start,edits.caller],[edits.join,Uint8Array.of(11)]]);
  verifyInsertions(before.bodies.get(privateIndex),after.bodies.get(privateIndex),
    [[edits.at,edits.callee]]);
  return indices;
}
