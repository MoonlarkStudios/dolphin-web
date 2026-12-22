// SPDX-License-Identifier: GPL-2.0-or-later
// A static diagnostic on reconciled, ordered guest source only. Analyze
// the known suffix before a boundary and the known prefix after it. Never
// skip an unknown instruction to find a match. This is not a lowering
// proof. Helpers, faults, mode exits and other public entries still matter.
function effects(w) {
  const op = w >>> 26;
  const rt = 1 << (w >>> 21 & 31), ra = 1 << (w >>> 16 & 31);
  const base = ra === 1 ? 0 : ra;
  const xo = w >>> 1 & 1023;
  switch (op) {
    case 14: case 15: // addi, addis
    case 32: case 34: case 40: case 42: // lwz, lbz, lhz, lha
      return [base,rt];
    case 36: case 38: case 44: // stw, stb, sth
      return [base | rt,0];
    case 37: // stwu reads the old base before updating it
      return base ? [base | rt,base] : null;
    case 48: case 50: case 52: case 54: case 56: case 60:
      return [base,0]; // Displacement FP and paired loads and stores.
    case 10: case 11: // cmpli, cmpi read r0 as an ordinary register
      return [ra,0];
    case 20: // rlwimi
      return [rt | ra,ra];
    case 21: case 24: case 25: case 26: case 27: case 28: case 29:
      return [rt,ra]; // rlwinm and logical immediates
    case 31:
      if (xo === 444) return [rt | (1 << (w >>> 11 & 31)),ra]; // or, mr
      if (!(w & 1) && xo === 339) return [0,rt]; // mfspr
      if (!(w & 1) && xo === 467) return [rt,0]; // mtspr
      return null;
    case 4: // Only the arithmetic forms admitted by the paired compiler.
      if ([28,30].includes(w & 63) || ([24,26].includes(w & 63) && !(w & 0xf800)))
        return [0,0];
      return null;
    case 16: case 18: case 59: case 63:
      return [0,0]; // No integer register operands.
    case 19:
      return w === 0x4e800020 ? [0,0] : null;
    default: return null;
  }
}

function trace(words) {
  let reads = 0, writes = 0, complete = true;
  const stackWrites = [];
  for (const word of words) {
    const effect = effects(word);
    if (!effect) {
      complete = false;
      writes = 0;
      continue;
    }
    const [inputs,outputs] = effect;
    if (outputs & 2) stackWrites.push(word);
    if (complete) reads |= inputs & ~writes;
    writes |= outputs;
  }
  return {reads,writes,complete,stackWrites};
}

// A caller can use r1 again after the callee has restored its entry
// value. Count the static dependency separately. This never permits
// suppressing the actual store or moving a fault past the update.
function restoresStack({complete,stackWrites}) {
  if (!complete || stackWrites.length !== 2) return false;
  const [store,add] = stackWrites;
  return store >>> 16 === 0x9421 && add >>> 16 === 0x3821 &&
    (store << 16 >> 16) + (add << 16 >> 16) === 0;
}

function count(mask) {
  let bits = 0;
  for (; mask; mask &= mask-1) ++bits;
  return bits;
}

// Only follow the outgoing edge of an unconditional return. Never assume
// a multi-block target used its original entry to reach the continuation.
export function registerFlow(caller,target,continuation) {
  const a = trace(caller), b = trace(target);
  const args = (a.writes & b.reads) >>> 0;
  if (target.at(-1) !== 0x4e800020) return {args,results:null,complete:false};
  const c = trace(continuation);
  const results = b.writes & c.reads;
  const stackRestored = !!(results & 2) && restoresStack(b);
  return {args,results:(stackRestored ? results & ~2 : results) >>> 0,
    untouched:a.complete && b.complete && c.complete ? (c.reads & ~b.writes) >>> 0 : 0,
    overwritten:a.writes >>> 0,
    stackRestored,complete:a.complete && b.complete && c.complete};
}

export function gprFlow(caller,target,continuation) {
  const {untouched,overwritten,...flow} = registerFlow(caller,target,continuation);
  return {...flow,args:count(flow.args),results:flow.results === null ? null : count(flow.results)};
}
