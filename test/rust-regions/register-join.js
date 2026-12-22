// SPDX-License-Identifier: GPL-2.0-or-later
// Keep every existing local edge. Combine two entire, ordered, frozen
// units only inside the image where both were independently proposed.
const check = ok => { if (!ok) throw Error('Invalid register run groups'); };

export function joinGroups(recipe) {
  check(Array.isArray(recipe) && recipe.length === 2 &&
    recipe.every(g => Array.isArray(g) && g.length >= 2 && g.length <= 24));
  const expected = recipe.map(g => g.slice()), entries = expected.flat();
  check(new Set(entries).size === entries.length && entries.every(pc =>
    Number.isInteger(pc) && pc >= 0x80000000 && pc < 0x81800000 && pc%4 === 0));
  let done = false;
  function group(image,groups,members,primary) {
    const positions = new Map();
    for (const [index,unit] of groups.entries())
      for (const i of unit) positions.set(image.functions[i].entry,index);
    if (!entries.some(pc => positions.has(pc))) return;
    check(!done);
    const [left,right] = expected.map(row => {
      const at = positions.get(row[0]), unit = groups[at];
      check(unit?.length === row.length && row.every((pc,k) =>
        positions.get(pc) === at && members.get(primary.get(pc)) === unit[k]));
      return at;
    });
    check(left !== right);
    const combined = groups[left].concat(groups[right]);
    groups.splice(Math.max(left,right),1);
    groups[Math.min(left,right)] = combined;
    done = true;
  }
  return {group,verify:() => check(done)};
}
