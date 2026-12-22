// SPDX-License-Identifier: GPL-2.0-or-later
// Run in the page before preparation. Fingerprint only the ordered queue
// metadata. The diagnostic changes code size and may shift heap bases.
// Neither the module bytes nor addresses are returned to the runner.
export function observePlan(core = window.EJS_emulator.Module) {
  const submit = core._DolphinWeb_AotQueueRegion;
  const parts = [];
  core._DolphinWeb_AotQueueRegion = function(...args) {
    const [, , ptr, entries, spans, ranges, hashes, members] = args;
    if (spans !== ptr + entries * 4 || hashes !== spans + ranges * 8)
      throw Error('Unexpected region queue layout');
    const words = entries + ranges * 2 + members * 3;
    const copy = new Uint32Array(3 + words);
    copy.set([entries, ranges, members]);
    copy.set(new Uint32Array(core.HEAPU8.buffer, ptr, words), 3);
    parts.push(crypto.subtle.digest('SHA-256', copy));
    return submit.apply(this, args);
  };
  window.readRegionPlan = async modules => {
    core._DolphinWeb_AotQueueRegion = submit;
    if (!parts.length || parts.length !== modules) throw Error('Incomplete region plan');
    const digests = await Promise.all(parts);
    const bytes = new Uint8Array(32 * modules);
    digests.forEach((hash, i) => bytes.set(new Uint8Array(hash), i * 32));
    return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)),
      b => b.toString(16).padStart(2, '0')).join('');
  };
}
