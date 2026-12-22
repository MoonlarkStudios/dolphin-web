// SPDX-License-Identifier: GPL-2.0-or-later
import {createHash} from 'node:crypto';
import {chromiumOptions as original} from '../../../chromium.mjs';
import {beginGuestTrace as trace} from '../../../guest-trace.mjs';
import {checkpoints} from '../../../rust-regions/tier-window.mjs';
import {rankedWeights} from '../../../rust-regions/machine-sample.mjs';
export {requireHardware} from '../../../chromium.mjs';
export {sample} from '../../../rust-regions/machine-sample.mjs';

let times;
export function chromiumOptions() {
  const options = original();
  if (!options.chromiumSandbox || options.args.some(a => a.startsWith('--js-flags') || a === '--no-sandbox'))
    throw Error('Unexpected browser configuration');
  return {...options, args:[...options.args, '--js-flags=--trace-wasm-compilation-times']};
}

export async function beginGuestTrace(browser) {
  const finish = await trace(browser);
  return async () => {
    const marks = await finish();
    times = checkpoints(marks);
    return marks;
  };
}

// Only after sampling has stopped, obtain a fresh installed-owner witness.
// The id is an ordinal within the matching replay, never an address.
export async function saveBodies(page, thread, prepared) {
  const rows = rankedWeights(thread);
  const {roster, body, changed} = await page.evaluate(id => {
    const names = window.machineNames();
    const roster = [];
    for (let start = 0; start < names.length; start += 128) {
      const batch = names.slice(start, start + 128);
      for (const b of window.machineBodies(batch.map(p => p[1]), false)) {
        const [name, index] = names[roster.length];
        if (name !== b.name || index !== roster.length) throw Error('Invalid installed body');
        roster.push([name, b.index, b.wasmBytes, b.privateIndex ?? null, b.privateBytes ?? null]);
      }
    }
    return {roster, body:window.machineBodies([id], true)[0], changed:window.machineReplacements().length};
  }, Number(process.env.TIER_STUDY_OWNER));
  if (!times || changed !== (prepared.rust?.changed ?? 0)) throw Error('Incomplete profile');
  const {module, ...owner} = body;
  owner.digest = createHash('sha256').update(Buffer.from(module, 'base64')).digest('hex');
  // Mirror saveBodies: retain the ranked map only in private IPC.
  for (const window of [thread, ...thread.periods]) delete window.all.cpuProfile.coverage;
  await new Promise((resolve, reject) => process.send({times, roster, owner, rows}, error =>
    error ? reject(error) : resolve()));
}
