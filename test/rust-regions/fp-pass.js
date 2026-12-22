// SPDX-License-Identifier: GPL-2.0-or-later
// Test-server only. Observe the original roster before final assembly.
// All counters belong to a separate replay and survive through shutdown.
export function fpPass(core, outline, instrument) {
  const capacity = 32768;
  const base = instrument && core._malloc(16*capacity) >>> 0;
  const view = () => new BigUint64Array(core.HEAPU8.buffer,base,2*capacity);
  if (instrument) {
    if (!base || base % 8) throw Error('Unaligned FP counters');
    view().fill(0n);
  }
  const identity = [], selected = [], totals = {groups:0, modules:0, fragments:0, changed:0, pairs:0, sites:0,
    original:0, reduced:0};
  let failed = false, sealed = false;

  function group(fragments) {
    if (failed || sealed || !fragments.length) throw Error('Invalid FP assembly');
    const previous = totals.changed;
    ++totals.groups;
    totals.fragments += fragments.length;
    const id = fragments.reduce((minimum,f) => Math.min(minimum,...f.entries),Infinity);
    const output = fragments.map((f,index) => {
      if (f.cold) return f;
      const result = outline(f);
      if (!result) return f;
      const {fragment, pairs, sites} = result;
      const before = f.code.length, after = fragment.code.length;
      if (before < 4096 || !Number.isInteger(pairs) || pairs < 4 || sites.length !== 2*pairs ||
          after !== before-8*sites.length || fragment.entry !== f.entry ||
          fragment.entries !== f.entries || totals.changed >= capacity)
        throw Error('Invalid FP selection');
      totals.original += before;
      totals.reduced += after;
      totals.sites += sites.length;
      totals.pairs += pairs;
      identity.push(totals.groups,index,f.entry,before,after,sites.length,...sites);
      const slot = totals.changed++;
      if (!instrument) return fragment;
      const hex = i => i.toString(16).padStart(8,'0');
      selected.push({name:'r'+hex(id)+'_f'+hex(f.entry),bytes:before,sites:sites.length});
      const address = base + 16*slot;
      return instrument({...fragment,sites:[{offset:19,address},
        ...sites.map(offset => ({offset,address:address+8}))]});
    });
    if (previous !== totals.changed) ++totals.modules;
    return output;
  }

  return {
    rewrite(fragments) {
      try { return group(fragments); } catch (e) { failed = true; throw e; }
    },
    async report() {
      if (failed || sealed || !totals.changed) throw Error('Incomplete FP outline');
      sealed = true;
      const bytes = await crypto.subtle.digest('SHA-256',new Uint32Array(identity));
      return {...totals, digest:Array.from(new Uint8Array(bytes),b=>b.toString(16).padStart(2,'0')).join(''),
        mode:instrument ? 'hits' : 'timing', pass:'fpOutline'};
    },
    selected() {
      if (!sealed || failed || !instrument || selected.length !== totals.changed)
        throw Error('Incomplete private FP roster');
      return selected;
    },
    sample() {
      if (!sealed || failed || !instrument) throw Error('Unmarked FP outline');
      const data = view();
      return Array.from({length:2*totals.changed},(_,i) => Number(Atomics.load(data,i)));
    }
  };
}

export function fpDifference(start, end, selected) {
  const count = n => Number.isSafeInteger(n) && n >= 0;
  if (![start,end].every(v => Array.isArray(v) && v.length && v.length%2 === 0 && v.every(count)) ||
      start.length !== end.length || selected.length*2 !== start.length) throw Error('Invalid FP snapshot');
  const owners = [];
  let entries = 0, calls = 0, entered = 0, called = 0;
  for (let i=0; i<start.length; i+=2) {
    const a = end[i]-start[i], b = end[i+1]-start[i+1];
    owners.push({...selected[i/2],entries:a,calls:b});
    entries += a;
    calls += b;
    entered += Number(a>0);
    called += Number(b>0);
    if (![a,b,entries,calls].every(count)) throw Error('Invalid FP count');
  }
  return {entries,calls,entered,called,owners};
}
