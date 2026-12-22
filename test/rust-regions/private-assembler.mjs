// SPDX-License-Identifier: GPL-2.0-or-later
// Test-only. Only the original fragments own PCs, table slots and cache
// metadata. A private body inherits its owner's layout and heap bases.
export function privateBodies(fragments) {
  const extra = [], siblings = new Map();
  for (const [i, owner] of fragments.entries()) {
    const cold = owner.cold;
    if (cold === undefined) continue;
    const calls = owner.relocs?.filter(r => r.kind === 'privateCall') ?? [];
    const tail = owner.relocs?.some(r => r.kind === 'cold');
    if (!(cold?.code instanceof Uint8Array) || !cold.code.length || !Array.isArray(cold.relocs) ||
        Object.keys(cold).some(key => key !== 'code' && key !== 'relocs') ||
        cold.relocs.some(r => r.kind === 'cold' || r.kind === 'privateCall') ||
        calls.length !== (tail ? 0 : 1))
      throw Error('Invalid private region body');
    siblings.set(i, fragments.length + extra.length);
    extra.push(cold);
  }
  return {allBodies:extra.length ? fragments.concat(extra) : fragments, siblings};
}

// Extend the pinned assembler in memory. All function bodies pass through
// the original import, relocation, heap-rebasing and branch-hint machinery.
// Keep the ordinary list for entryOwner, the exported table and its elements.
export function privateAssembler(source) {
  function patch(anchor, replacement) {
    const parts = source.split(anchor);
    if (parts.length !== 2) throw Error('Unexpected private assembler source');
    source = parts.join(replacement);
  }

  patch('const used = new Set();\n  for (const f of fragments) for (const r of f.relocs ?? [])',
    `const {allBodies, siblings} = (${privateBodies})(fragments);
  const used = new Set();
  for (const f of allBodies) for (const r of f.relocs ?? [])`);
  patch('const LOCAL_FUNCTIONS = 3 + fragments.length;', 'const LOCAL_FUNCTIONS = 3 + allBodies.length;');
  patch('const bodies = fragments.map((f, fi) => {', 'const bodies = allBodies.map((f, fi) => {');
  patch('else if (r.kind === "dispatch") index = INNER;',
    `else if (r.kind === "dispatch") index = INNER;
      else if (r.kind === "cold") {
        if (opcode !== OP.returnCall || !siblings.has(fi) ||
            Object.keys(r).some(key => key !== "kind" && key !== "offset"))
          throw Error("Invalid private tail call");
        index = FIRST + siblings.get(fi);
      }
      else if (r.kind === "privateCall") {
        const target = entryOwner.get(r.targetPc);
        if (opcode !== OP.call || !siblings.has(fi) || target === undefined || target === FIRST + fi ||
            Object.keys(r).some(key => !["kind","offset","targetPc"].includes(key)))
          throw Error("Invalid private ordinary call");
        index = FIRST + siblings.get(fi);
      }`);
  patch('const hinted = fragments.map((f, i) => [FIRST + i,',
    'const hinted = allBodies.map((f, i) => [FIRST + i,');
  const names = '...fragments.map((f, i) => [FIRST + i, `${rid}_f${hex(f.entry)}`])];';
  patch(names, names + `
    for (const [owner, i] of siblings) {
      const from = fragments[owner];
      const ordinary = from.relocs.some(r => r.kind === "privateCall");
      fnNames.push([FIRST + i, ordinary ? rid + "_return_" + hex(from.entry) : "paired_cold_" + owner]);
    }`);
  return source;
}

export async function loadPrivateAssembler(source) {
  return import('data:text/javascript;base64,' + Buffer.from(privateAssembler(source)).toString('base64'));
}
