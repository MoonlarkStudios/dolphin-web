// SPDX-License-Identifier: GPL-2.0-or-later
// Rust recognizes the pinned control flow. Only the host sees the entry
// ownership that decides whether a call links to a body or the exit stub.
export const callCounters = Object.freeze([
  'activations', 'marked', 'fpRejected', 'missed', 'returned', 'capped',
  'invoked', 'propagated', 'mismatched', 'resumed', 'redispatched',
  'stub', 'small', 'smallResumed', 'stubResumed'
]);

const pc = n => Number.isInteger(n) && n >= 0 && n <= 0xffffffff && n % 4 === 0;
const binOf = Object.freeze(Object.fromEntries(callCounters.map((name, i) => [name, i])));

// This is a size and relocation filter only. A fragment can still contain
// multiple blocks, FP instructions, memory operations and indirect exits.
export function callTargets(fragments) {
  if (!Array.isArray(fragments) || !fragments.length) throw Error('Missing call group');
  const targets = new Map();
  for (const f of fragments) {
    if (!(f?.code instanceof Uint8Array) || !f.code.length || !Array.isArray(f.relocs) ||
        !Array.isArray(f.entries) || !f.entries.includes(f.entry))
      throw Error('Invalid call fragment');
    const small = f.code.length <= 1024 &&
      f.relocs.every(r => r.kind === 'dispatch' || r.kind === 'hint');
    for (const entry of f.entries) {
      if (!pc(entry) || targets.has(entry)) throw Error('Invalid call ownership');
      targets.set(entry, small ? binOf.small : binOf.invoked);
    }
  }
  return targets;
}

const opcodes = [0x20, 2, 0x0f, 0x20, 0x41, 0x12, 0x10, 0x20, 0x41, 0x41, 0x41];

// Pair the capped tail call with the regular call to the same target.
// Keep results in program order. Never expose guest addresses in reports.
export function callSites({code, relocs}, targets) {
  const calls = new Map(), jumps = new Map();
  for (const r of relocs) {
    if (r.kind !== 'call' && r.kind !== 'jump') continue;
    const sites = r.kind === 'call' ? calls : jumps;
    if (!pc(r.targetPc) || !Number.isSafeInteger(r.offset) || r.offset < 1 ||
        r.offset + 5 > code.length || sites.has(r.offset - 1))
      throw Error('Invalid call relocation');
    sites.set(r.offset - 1, r.targetPc);
  }

  let next = 0, cap, target;
  return {
    total:calls.size,
    classify(offset, bin) {
      // Activation, head, optional FP refusal, zero or more call
      // sequences (5–9 with optional 10), then miss and return.
      if ((next === binOf.fpRejected || next === binOf.redispatched) && bin !== next)
        next = binOf.capped;
      if (next === binOf.capped && bin === binOf.missed) next = binOf.missed;
      if (bin !== next || code[offset] !== opcodes[bin]) throw Error('Invalid call sequence');
      next = bin + 1;
      if (bin === binOf.fpRejected || bin === binOf.redispatched) next = binOf.capped;
      if (bin === binOf.returned) next = -1;
      if (bin === binOf.capped) {
        cap = jumps.get(offset);
        if (cap === undefined) throw Error('Missing capped call');
      } else if (bin === binOf.invoked) {
        if (calls.get(offset) !== cap) throw Error('Inconsistent call target');
        calls.delete(offset);
        target = targets.get(cap) ?? binOf.stub;
        return target;
      } else if (bin === binOf.resumed) {
        if (target === binOf.small) return binOf.smallResumed;
        if (target === binOf.stub) return binOf.stubResumed;
      }
      return bin;
    },
    complete() {
      if (next !== -1 || calls.size) throw Error('Incomplete call sites');
    }
  };
}

export function checkCalls({sites:s, inspected, fragments, callRelocations}, counts) {
  const total = s.invoked + s.small + s.stub;
  // The source reads counters separately while the CPU can still run.
  // Enforce exact conservation on static sites. At most 64 calls per
  // refused fragment can lack a matching insertion point.
  if (!Number.isSafeInteger(callRelocations) || total > callRelocations || !total ||
      callRelocations - total > 64 * (fragments - inspected) ||
      total > 64 * inspected || s.marked !== inspected || s.missed !== inspected ||
      s.returned !== inspected || s.fpRejected > inspected ||
      s.capped !== total || s.mismatched !== total || s.propagated !== total ||
      s.resumed !== s.invoked || s.smallResumed !== s.small || s.stubResumed !== s.stub ||
      s.redispatched > total || !(counts.invoked + counts.small + counts.stub) || !counts.marked)
    throw Error('Incomplete call census');
}
