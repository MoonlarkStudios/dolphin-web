// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';

// The two engines can allocate RAM at different addresses. Check against
// live CPU bases before comparing bytes at a common base. Register-only
// programs must have zero relocation sites, so even one differing code
// byte still fails. Install the original module in each CPU.
function registerHeap({module:m}, bytes, regionHeapOfBytes) {
  const ptr = m._malloc(8);
  try {
    m._DolphinWeb_AotRegionHeapBases(ptr);
    const [ramBase, l1Base] = new Uint32Array(m.HEAPU8.buffer, ptr, 2);
    const expected = {ramBase, l1Base, sites:[]};
    assert.deepEqual(regionHeapOfBytes(bytes), expected);
    return expected;
  } finally { m._free(ptr); }
}

export function pairedInstaller({baseline, core, compile, install, regionHeapOfBytes, patchRegionHeap}) {
  baseline.setRegionsEnabled(true);
  baseline.setRegionChaining(true);
  // In a browser each CPU runs in its own worker. The upstream allocator
  // stores free funcref slots and pending fragment handles on globalThis.
  // Keep those per table when installing both engines in one Node realm.
  const slots = [], fragments = new Map();
  function inControlTable(action) {
    const {_dolphinFreeTableSlots:free, _dolphinRegionFragments:pending} = globalThis;
    globalThis._dolphinFreeTableSlots = slots;
    globalThis._dolphinRegionFragments = fragments;
    try {
      return action();
    } finally {
      globalThis._dolphinFreeTableSlots = free;
      globalThis._dolphinRegionFragments = pending;
    }
  }
  return function pair(at, program) {
    const control = inControlTable(() => compile(program, at, baseline, true));
    const probe = compile(program, at, core, true);
    assert.deepEqual(probe.entries, control.entries);
    const base = registerHeap(baseline, control.bytes, regionHeapOfBytes);
    registerHeap(core, probe.bytes, regionHeapOfBytes);
    assert.deepEqual(patchRegionHeap(probe.bytes, base), control.bytes);
    inControlTable(() => install(control, undefined, baseline));
    install(probe);
  };
}
