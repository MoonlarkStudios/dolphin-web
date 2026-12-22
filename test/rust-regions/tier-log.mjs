// SPDX-License-Identifier: GPL-2.0-or-later
// A compilation event gives a module address, function index and body
// length. Guest names and module identities stay inside this profile.
export const fragment = /^r[0-9a-f]{8}_f[0-9a-f]{8}$/;
export class PilotError extends Error {}

// Same Linux CLOCK_MONOTONIC microseconds as guest-scheduler.mjs.
export const now = () => Number(process.hrtime.bigint() / 1000n);

// An incomplete trace from a larger module can look like a complete
// trace from a smaller one. Include the three possible local headers.
function compatible(map, {first, bodies}) {
  for (const [index, {length}] of map) {
    if (index < first - 3 || index >= first + bodies.length) return false;
    if (index >= first && bodies[index - first][1] !== length) return false;
  }
  return true;
}

export function collect(clock = now) {
  const modules = new Map();
  let records = 0, conflicts = 0;

  function line(text) {
    if (/\[err\].*(?:unrecognized flag|unknown flag|error.*flag)/i.test(text))
      throw new PilotError('Unavailable compiler trace');
    if (!text.includes('[out] Compiled function ')) return;
    const m = /\[out\] Compiled function (0x[0-9a-f]+)#(\d+) using (Liftoff|TurboFan), .*? bodysize (\d+) codesize /.exec(text);
    if (!m || ++records > 2000000) throw new PilotError('Malformed Wasm compilation trace');
    const [, id, index, tier, size] = m;
    const i = Number(index), length = Number(size);
    if (!Number.isSafeInteger(i) || !Number.isSafeInteger(length) || !length)
      throw new PilotError('Invalid Wasm function size');
    if (!modules.has(id)) modules.set(id, new Map());
    const map = modules.get(id);
    if (!map) return;
    const prev = map.get(i);
    const bit = tier === 'TurboFan' ? 2 : 1;
    if (prev && (prev.length !== length || (prev.tiers & bit))) {
      modules.set(id, null); // Different modules can reuse an address.
      ++conflicts;
      return;
    }
    map.set(i, {length, tiers:(prev?.tiers ?? 0) | bit,
      turboFan:bit === 2 ? clock() : prev?.turboFan});
  }

  function finish(groups) {
    if (!records || !groups.length) throw new PilotError('Missing compilation evidence');
    const masks = new Map(), names = new Set(), turboFan = new Map();
    let matched = 0, ambiguous = 0;
    const candidates = new Map();
    for (const group of groups) {
      const {first, bodies} = group;
      if (!Number.isSafeInteger(first) || first < 4 || !Array.isArray(bodies) || !bodies.length)
        throw new PilotError('Invalid module shape');
      for (const [name, size] of bodies) {
        if (!fragment.test(name) || names.has(name) || !Number.isSafeInteger(size) || size < 1)
          throw new PilotError('Invalid module body');
        names.add(name);
      }
      // Require the entire vector at the original function indices. Drop
      // short groups, partial observations and either kind of ambiguity.
      if (bodies.length < 6) continue;
      const found = [];
      for (const map of modules.values()) {
        if (!map || map.size < bodies.length || map.size > bodies.length + 3) continue;
        if (!bodies.every(([, size], i) => map.get(first + i)?.length === size)) continue;
        if ([...map.keys()].some(i => i < first - 3 || i >= first + bodies.length)) continue;
        found.push(map);
      }
      if (found.length === 1) candidates.set(group, found[0]);
      else if (found.length) ++ambiguous;
    }
    for (const [group, map] of candidates) {
      if (groups.some(other => other !== group && compatible(map, other))) {
        ++ambiguous;
        continue;
      }
      ++matched;
      const {first, bodies} = group;
      for (const [i, [name]] of bodies.entries()) {
        const entry = map.get(first + i);
        masks.set(name, entry.tiers);
        if (entry.turboFan !== undefined) turboFan.set(name, entry.turboFan);
      }
    }
    if (!matched) throw new PilotError('No unambiguous full module observations ' +
      JSON.stringify({records, modules:modules.size, groups:groups.length, conflicts, ambiguous}));
    return {masks, turboFan, launch:{records, modules:modules.size, groups:groups.length,
      conflicts, ambiguous, matched, bodies:names.size, matchedBodies:masks.size}};
  }
  return {line, finish};
}
