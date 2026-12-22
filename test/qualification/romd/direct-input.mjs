// SPDX-License-Identifier: GPL-2.0-or-later
// The direct lab still has a v1 pair descriptor for ROMD. Identify the
// compiler that actually ran, never the unused batch worker in that pair.
export function directAbi(d) {
  // Older paired receipts predate the ABI field. Package descriptors
  // have always carried it and must still specify their exact file.
  if (!Object.hasOwn(d,'abi')) return 'paired_v1';
  if (d.abi !== 'paired_v1' && d.abi !== 'register_save_v1')
    throw Error('Invalid direct compiler ABI');
  return d.abi;
}

export function directMarkers(abi) {
  return abi === 'register_save_v1' ? ['hot','fallback'] : ['hot','cold','fallback','interpreted'];
}

export function directSelection(pair,variant) {
  const d = pair.direct;
  const file = d?.abi === 'register_save_v1' ? 'register-save.wasm' : 'paired-worker.wasm';
  if (pair.assembly || pair.placement || !['rust','baseline'].includes(variant) ||
      !d || !Object.hasOwn(d,'abi') || d.trailer !== 'LAB1' ||
      d.file !== 'data/cores/dolphin-webgpu/direct/'+file ||
      typeof d.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(d.sha256) || d.sha256 === pair.worker?.sha256)
    throw Error('Invalid direct compiler selection');
  const apply = variant === 'rust';
  return {direct:{abi:directAbi(d),apply,sha256:d.sha256},...(apply && {worker:d.sha256,assembly:'inline'})};
}

// Invoked only in the isolated, freshly opened smoke-test player.
export async function observeDirect({origin,version,identity}) {
  const meta = document.querySelector('meta[name="romd-dolphin"]');
  if (!window.crossOriginIsolated || window === window.top || location.origin !== origin ||
      !/^[0-9a-f]{64}$/.test(identity) ||
      meta?.content !== ['rust',version,identity,1].join(':'))
    throw Error('Unexpected direct observation');
  const path = origin+'/dolphin/lab/'+identity+'/data/cores/dolphin-webgpu/direct/direct-session.js';
  (await import(path)).observeDirect();
}

export function readDirect() {
  const d = window.EJS_emulator.Module.dolphinDirect();
  const keys = ['abi','hot','cold','fallback','interpreted'].filter(k => Object.hasOwn(d,k));
  return Object.fromEntries(keys.map(k => [k,d[k]]));
}

export function directInterval(start,end,abi = directAbi(start)) {
  const keys = directMarkers(abi);
  for (const snapshot of [start,end]) {
    const fields = keys.length+Number(Object.hasOwn(snapshot,'abi'));
    if (directAbi(snapshot) !== abi || Object.keys(snapshot).length !== fields)
      throw Error('Qualification failed at direct counters');
  }
  const delta = {};
  for (const key of keys) {
    const before = start[key], after = end[key];
    if (!Number.isSafeInteger(before) || before < 0 || !Number.isSafeInteger(after) || after < before)
      throw Error('Qualification failed at direct counters');
    delta[key] = after-before;
  }
  return delta;
}
