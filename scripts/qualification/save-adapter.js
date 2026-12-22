// SPDX-License-Identifier: GPL-2.0-or-later
// Installed as backend.js only for an explicit register-save lab.
import {registerSaveCompiler} from './register-save.js';

export const abi = 'register_save_v1';
export const pass = 'registerSave';
export const file = 'register-save.wasm';
export const labels = ['hot','fallback'];

// Avoid copying a source snapshot unless there is a multiple store.
// Only the analyzer binding, scanner and Rust planner can approve it.
export function eligible(packet) {
  if (packet[11] !== 4 || packet[12] < 2 || packet[12] > 64) return false;
  for (let i = 14; i < packet.length; i += 12) if (packet[i] >>> 26 === 47) return true;
  return false;
}

export function compiler(census,worker,host) {
  if (census !== worker) throw Error('Expected an integrated register-save module');
  return registerSaveCompiler(worker,host);
}
