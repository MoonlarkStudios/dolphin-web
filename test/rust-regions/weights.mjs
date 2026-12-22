// SPDX-License-Identifier: GPL-2.0-or-later
import {regionProfile} from '../desktop/region-profile.mjs';

// Names include guest addresses. Use them only for this launch and never
// as keys in the persisted report. Zero flags represent a real lookup.
export function coverageMap(entries, nodes = []) {
  if (!Array.isArray(entries) || !entries.length) throw Error('Missing region coverage');
  const map = new Map();
  for (const item of entries) {
    if (!Array.isArray(item) || item.length !== 2) throw Error('Invalid region metadata');
    const [name, flags] = item;
    if (typeof name !== 'string' || !/^r[\da-f]{8}_f[\da-f]{8}$/.test(name) ||
        !Number.isSafeInteger(flags) || flags < 0 || flags >= 128 || map.has(name))
      throw Error('Invalid region coverage key');
    map.set(name, flags);
  }
  // If two scripts have the same body name, neither can establish
  // ownership. Keep their CPU in the unmatched denominator.
  const owners = new Map();
  for (const {callFrame:{functionName:name, scriptId}} of nodes) {
    if (!map.has(name)) continue;
    if (!scriptId || (owners.has(name) && owners.get(name) !== scriptId)) map.delete(name);
    else owners.set(name, scriptId);
  }
  return map;
}

const close = (a, b) => Math.abs(a - b) < 0.001;
const duration = n => Number.isFinite(n) && n >= 0;

function weights({coverage, fragments, estimatedMs}) {
  const {unmappedMs, unmappedFragments, byFlagsMs} = coverage ?? {};
  if (!duration(unmappedMs) || !Number.isSafeInteger(unmappedFragments) || unmappedFragments < 0 ||
      unmappedFragments > fragments.functions || (!unmappedFragments && unmappedMs !== 0) ||
      !byFlagsMs || typeof byFlagsMs !== 'object' || Array.isArray(byFlagsMs))
    throw Error('Invalid unmatched fragment weight');
  const result = Array(129).fill(0);
  result[128] = unmappedMs;
  for (const [key, ms] of Object.entries(byFlagsMs)) {
    if (!Number.isInteger(+key) || +key < 0 || +key >= 128 || key !== String(+key) || !duration(ms))
      throw Error('Unknown eligibility mask');
    result[+key] = ms;
  }
  if (!close(result.reduce((a, b) => a + b), estimatedMs.fragment))
    throw Error('Missing fragment CPU weight');
  return result;
}

function checkedWeights(thread) {
  const profile = regionProfile(thread);
  const total = weights(thread.all.cpuProfile);
  const periods = thread.periods.map(p => weights(p.all.cpuProfile));
  if (total.some((ms, i) => !close(ms, periods.reduce((sum, row) => sum + row[i], 0))))
    throw Error('Inconsistent period weights');
  if (!(total.slice(0, 128).some(ms => ms > 0))) throw Error('No matched fragment samples');
  return {profile, total};
}

// These are whole-function ceilings. The pass can affect a cold path
// inside a hot function. A function eligible for two passes counts in
// both individual percentages and only once in their union.
export function coverageSummary(thread) {
  const {profile, total} = checkedWeights(thread);
  const share = matches => 100 * total.reduce((n, ms, mask) =>
    n + (mask < 128 && matches(mask) ? ms : 0), 0) / thread.all.cpuMs;
  const eligible = ['registers','branches','guards','forward','tables'].map((key, bit) =>
    [key, share(mask => mask & (1 << bit))]);
  return {samples:profile.samples, bodyPercent:profile.percent.fragment,
    unmatchedPercent:100 * total[128] / thread.all.cpuMs,
    eligiblePercent:Object.fromEntries(eligible),
    anyPercent:share(mask => mask & 31), nonePercent:share(mask => !(mask & 31)),
    sizePercent:[0, 1, 2, 3].map(i => share(mask => (mask >> 5) === i))};
}

// An instruction family only describes the words found in the planned
// range. It does not imply that Rust can compile or install that range.
const families = ['secondary', 'direct', 'immediate', 'return', 'compare', 'memory', 'control',
  'integer', 'floating', 'paired', 'other', 'split', 'range', 'stale', 'differentEntries'];

export function sourceSummary(thread, {rustSource, modules, entries}) {
  const {profile, total} = checkedWeights(thread);
  const {groups, entries:claimed, directGroups, counts, identity} = rustSource ?? {};
  const {compilerVersion, layout, codegenMask, stateLayout} = identity ?? {};
  const valid = n => Number.isInteger(n) && n >= 0 && n <= 0xffff_ffff;
  // Retain the original diagnostic for comparison with the corrected
  // analyzer. Neither compiler id grants permission to install a body.
  if (![0x72800025, 0x72c00025].includes(compilerVersion) || !valid(codegenMask) || !valid(layout) || !layout ||
      !Array.isArray(stateLayout) || stateLayout.length !== 4 || !stateLayout.every(valid) ||
      !valid(groups) || !groups || groups !== modules || !valid(claimed) || claimed !== entries ||
      !Array.isArray(counts) || counts.length !== families.length || !counts.every(valid) ||
      !valid(directGroups) || directGroups > groups || directGroups > counts[1] ||
      Boolean(counts[1]) !== Boolean(directGroups) ||
      total.slice(0, 128).some((ms, i) => ms > 0 && !counts[i]))
    throw Error('Invalid source coverage');
  const bodies = counts.reduce((sum, n) => sum + n);
  if (bodies < groups || bodies + counts[1] > entries || bodies < profile.functions -
      thread.all.cpuProfile.coverage.unmappedFragments || !counts.slice(1, 11).some(Boolean))
    throw Error('Missing source coverage');
  const percent = ms => 100 * ms / thread.all.cpuMs;
  const byFamily = Object.fromEntries(families.map((name, i) =>
    [name, {bodies:counts[i], percent:percent(total[i])}]));
  return {samples:profile.samples, bodyPercent:profile.percent.fragment, unmatchedPercent:percent(total[128]),
    groups, bodies, directGroups, compilerVersion, codegenMask, layout, stateLayout, byFamily};
}
