// SPDX-License-Identifier: GPL-2.0-or-later
import {beginRegionPlan} from './regions.js';
import {planMountedDisc} from './region-volume.js';

// The frontend calls this after JSPI boot. Its save/load controls fence
// RetroArch synchronously. No command can interleave a translation slice.
// Dolphin owns CPU-side installation and re-verification after a restore.
export function beginMountedRegions(core) {
  return beginRegionPlan(core, () => false, signal => planMountedDisc(core, signal));
}
