// SPDX-License-Identifier: GPL-2.0-or-later
// Private input to the test worker only. Preserve module order and logical
// ownership before physical expansion. Never serialize generated names,
// addresses, or the logical roster into a plan or a report.
export function splitSelection({mode, plan}, archive, discKey) {
  const requested = new Set(plan?.owners);
  const names = new Map();
  const modules = [], admissions = [];
  let count = 0, eligible = 0, sampled = 0;
  const hex = n => (n >>> 0).toString(16).padStart(8, '0');

  function select(claimed) {
    const group = claimed.map(f => [f.entry, f.entries, f.code.length]);
    modules.push(group);
    // Match the pinned assembler's name section. The region identifier
    // is its lowest owned entry, which need not be its first fragment.
    let lowest = 0xffffffff;
    for (const f of claimed) for (const pc of f.entries) lowest = Math.min(lowest, pc >>> 0);
    const offset = count;
    count += claimed.length;
    if (mode === 'record') {
      for (const [i, f] of claimed.entries()) {
        const name = 'r' + hex(lowest) + '_f' + hex(f.entry);
        names.set(name, names.has(name) ? -1 : offset + i);
      }
    }
    // physicalBodies asks only about intact, multi-piece fragments.
    // A trimmed logical body must fall back under every policy.
    return index => {
      ++eligible;
      const hit = requested.has(offset + index);
      if (hit) ++sampled;
      return mode === 'all' || (mode === 'sampled' && hit);
    };
  }

  function admit(region) {
    admissions.push(region.members);
  }

  async function finish(queue, splits) {
    if (!count || count !== splits.logical || modules.length !== queue.modules ||
        modules.length !== admissions.length)
      throw Error('Incomplete logical region roster');
    const bytes = new TextEncoder().encode(JSON.stringify([archive, discKey, modules, admissions]));
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    const identity = Array.from(hash, b => b.toString(16).padStart(2, '0')).join('');
    modules.length = admissions.length = 0;
    if (plan && (identity !== plan.identity || count !== plan.count))
      throw Error('Split plan does not match the worker and logical region roster');
    const expected = mode === 'all' ? eligible : mode === 'sampled' ? sampled : 0;
    if (splits.expanded !== expected || (plan && (!eligible || !sampled)))
      throw Error('Unconfirmed split selection');
    function record(frames) {
      const owners = frames.map(name => names.get(name));
      if (mode !== 'record' || !owners.length || owners.some(n => n === undefined || n < 0))
        throw Error('Unresolved restore samples');
      names.clear();
      return {version:1, count, identity, owners:owners.sort((a, b) => a - b)};
    }
    return {record, summary:{mode, eligible, sampled, requested:requested.size}};
  }
  return {select, admit, finish};
}

export function checkedPlan(value) {
  const {version, count, identity, owners} = value ?? {};
  if (version !== 1 || !Number.isSafeInteger(count) || count < 1 ||
      typeof identity !== 'string' || !/^[a-f0-9]{64}$/.test(identity) ||
      !Array.isArray(owners) || !owners.length || owners.length > count ||
      !owners.every((n, i) => Number.isSafeInteger(n) && n >= 0 && n < count &&
        (i === 0 || owners[i - 1] < n)))
    throw Error('Invalid split plan');
  return {version, count, identity, owners};
}
