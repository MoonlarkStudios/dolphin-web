// SPDX-License-Identifier: GPL-2.0-or-later
import {fragment, now} from '../../../rust-regions/tier-log.mjs';

export function check(value) {
  if (!value) throw Error('Unverified replay');
}

// These byte counts describe compiler output. They include both tiers
// when both appeared and do not infer whether either code object survived.
export function moduleTotals(events, start) {
  function tier(name) {
    const records = Array.from(events.values(), event => event[name]).filter(Boolean);
    const bytes = rows => rows.reduce((sum,row) => sum+row.bytes,0);
    return {functions:records.length, codeBytes:bytes(records),
      beforeStartBytes:bytes(records.filter(row => row.at < start))};
  }
  return {functions:events.size, liftoff:tier('Liftoff'), turboFan:tier('TurboFan')};
}

// Index every installed module's complete public and private vectors.
// Only the exact retained module also supplies three known local headers.
export function signatures(roster, module, targetId, expected) {
  const groups = new Map(), names = new Set();
  for (const [id, [name, index, length, extra, size]] of roster.entries()) {
    check(fragment.test(name) && !names.has(name));
    names.add(name);
    const prefix = name.slice(0, 9);
    if (!groups.has(prefix)) groups.set(prefix, {first:index, bodies:new Map(), ids:new Map()});
    const group = groups.get(prefix);
    function add(index, name, length) {
      check(Number.isSafeInteger(index) && index >= 4 && Number.isSafeInteger(length) &&
        length > 0 && !group.bodies.has(index));
      group.bodies.set(index, {name, length});
    }
    check(index === group.first + group.ids.size);
    add(index, name, length);
    if (extra !== null) add(extra, 'paired_cold_' + group.ids.size, size);
    else check(size === null);
    group.ids.set(id, index);
  }
  check(groups.size === expected);
  for (const {first, bodies} of groups.values())
    for (let i = 0; i < bodies.size; ++i) check(bodies.has(first + i));
  const group = groups.get(roster[targetId][0].slice(0,9));
  check(module.imports.length + 3 === group.first && module.bodies.size === group.bodies.size + 3);
  for (const [index, {code}] of module.bodies) {
    const name = module.names.get(index);
    if (index < group.first) group.bodies.set(index, {name, length:code.length});
    else check(group.bodies.get(index)?.length === code.length && group.bodies.get(index).name === name);
  }
  return {group, groups};
}

// V8 logs across processes share a stream. Do not use clock proximity,
// a single body size, an address alone or the order of completion.
export function trace(clock = now) {
  const observed = new Map();
  let records = 0, conflicts = 0;
  function line(text) {
    check(!/\[err\].*(?:unrecognized flag|unknown flag|error.*flag)/i.test(text));
    if (!text.includes('[out] Compiled function ')) return;
    const m = /\[out\] Compiled function (0x[0-9a-f]+)#(\d+) using (Liftoff|TurboFan), .*? bodysize (\d+) codesize (\d+)(?: name (\S+))?/.exec(text);
    check(m && ++records <= 2000000);
    const [, key, ordinal, tier, size, encoded, label] = m;
    const name = label?.startsWith('wasm-function') ? undefined : label;
    const index = +ordinal, length = +size, bytes = +encoded;
    check([index, length, bytes].every(Number.isSafeInteger) && length && bytes);
    if (!observed.has(key)) observed.set(key, new Map());
    const functions = observed.get(key);
    if (!functions) return;
    const event = functions.get(index) ?? {length};
    if (event.length !== length || event[tier] || (event.name && name && event.name !== name)) {
      observed.set(key, null);
      ++conflicts;
      return;
    }
    event.name ??= name;
    event[tier] = {bytes, at:clock()};
    functions.set(index, event);
  }

  function finish({group, groups}) {
    check(records > 0);
    let matched = 0, best = 0, bestHeaders = 0;
    let events;
    for (const map of observed.values()) {
      if (!map) continue;
      let seen = 0, headers = 0;
      for (const [index, expected] of group.bodies) {
        const event = map.get(index);
        if (event?.length !== expected.length || (event.name && event.name !== expected.name)) continue;
        if (index < group.first) ++headers;
        ++seen;
      }
      if (seen > best) { best = seen; bestHeaders = headers; }
      if (seen === group.bodies.size && seen === map.size) {
        ++matched;
        events = map;
      }
    }
    let alternatives = 0;
    // Even a complete vector might be a subset of a larger module trace.
    if (matched === 1) for (const other of groups.values()) {
      if (other === group) continue;
      const compatible = [...events].every(([index, event]) => {
        if (index < other.first) return index >= other.first - 3;
        const expected = other.bodies.get(index);
        return expected?.length === event.length && (!event.name || event.name === expected.name);
      });
      if (compatible) ++alternatives;
    }
    const proof = {records, modules:observed.size, conflicts, required:group.bodies.size,
      matching:best, matchingHeaders:bestHeaders, matched, alternatives,
      named:matched === 1 ? [...events.values()].filter(event => event.name).length : 0};
    return {proof, events:matched === 1 && !alternatives ? events : null};
  }
  return {line, finish};
}
