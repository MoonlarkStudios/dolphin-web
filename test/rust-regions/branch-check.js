// SPDX-License-Identifier: GPL-2.0-or-later
// Local placement control. Observe actual assembler resolutions. Do not
// change a guest instruction, relocation, helper or dispatch decision.

export function checkBranchRecipe({owners, edges}) {
  if (!Array.isArray(owners) || owners.length < 2 || owners.length > 5 ||
      !Array.isArray(edges) || edges.length < 1 || edges.length > 64 ||
      edges.some(e => !Number.isInteger(e.target) || e.target <= 0 || e.target >= owners.length ||
        (e.originalLocal !== undefined && e.originalLocal !== true) ||
        !Number.isInteger(e.block) || e.block < 0 || e.block >= owners[0].entries.length) ||
      edges.every(e => e.originalLocal) ||
      new Set(edges.map(e => e.target)).size !== owners.length-1 ||
      new Set(edges.map(e => e.block)).size !== edges.length)
    throw Error('Invalid branch selection');
}

export function branchCheck({owners,edges}, grouped, singletons) {
  const expected = new Map(), seen = new Map();
  const localTargets = new Set();
  for (const {target,originalLocal} of edges) {
    const pc = owners[target].entry;
    const isLocal = grouped || (!singletons && !!originalLocal);
    if (expected.has(pc) && localTargets.has(pc) !== isLocal)
      throw Error('Inconsistent branch target');
    if (isLocal) localTargets.add(pc);
    expected.set(pc,(expected.get(pc) ?? 0)+1);
  }
  let others = 0, otherLocal = 0;
  return {
    resolved(f, reloc, stub) {
      if (f.entry !== owners[0].entry) return;
      if (typeof stub !== 'boolean' || reloc.kind !== 'call' || f.code[reloc.offset-1] !== 16)
        throw Error('Unexpected branch relocation');
      const pc = reloc.targetPc;
      if (expected.has(pc)) {
        if (stub === localTargets.has(pc)) throw Error('Wrong call destination');
        seen.set(pc,(seen.get(pc) ?? 0)+1);
      } else {
        ++others;
        if (!stub) ++otherLocal;
      }
    },
    report(ops) {
      // An unvisited block can have the same call target. Reconcile
      // every relocation to that target, including repeated suffixes,
      // but count only selected sites in the study's edge total.
      const all = new Map();
      let end = 0, local = 0, extra = 0, extraLocal = 0;
      const destinations = owners[0].lengths.map(n => {
        end += n;
        const [pc,word] = ops[end-1];
        if (word >>> 26 !== 18 || !(word & 1)) return null;
        const offset = (word & 0x03fffffc) << 6 >> 6;
        const dest = (((word & 2) ? 0 : pc) + offset) >>> 0;
        all.set(dest,(all.get(dest) ?? 0)+1);
        return dest;
      });
      for (const {block,target} of edges) {
        if (destinations[block] !== owners[target].entry) throw Error('Changed linked branch');
      }
      for (const [pc,n] of expected) {
        if (seen.get(pc) !== all.get(pc)) throw Error('Incomplete branch resolutions');
        extra += all.get(pc)-n;
        if (localTargets.has(pc)) {
          local += n;
          extraLocal += all.get(pc)-n;
        }
      }
      return {edges:edges.length, local, others:others+extra, otherLocal:otherLocal+extraLocal};
    }
  };
}

// Preserve the existing assembler's resolved index. Record whether it
// chose the ordinary exit stub, including for unselected caller sites.
export function observeBranches(source) {
  const anchor = 'else if (r.kind === "call") index = entryOwner.get(r.targetPc >>> 0) ?? STUB;';
  const parts = source.split(anchor);
  if (parts.length !== 2) throw Error('Unknown call assembler');
  return parts.join(`else if (r.kind === "call") {
        index = entryOwner.get(r.targetPc >>> 0) ?? STUB;
        globalThis.rustBlocks.resolved(f, r, index === STUB);
      }`);
}
