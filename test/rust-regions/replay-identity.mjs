// SPDX-License-Identifier: GPL-2.0-or-later
import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';

const replay = '/data/cores/dolphin-webgpu/replay.js';

// The pinned presenter already records its chosen adapter. Expose that
// record to the loopback benchmark only. Nothing runs per frame and the
// reader never requests a second adapter or device.
export function exposeReplayAdapter(route,bytes) {
  if (route !== replay) return bytes;
  return bytes.toString() + `
globalThis.readStudyAdapter = () => {
  const {adapter,device} = rendererDiagnostics;
  if (!adapter?.selected || !device?.created || !renderGpu?.device) return null;
  const {vendor,architecture,device:id,description,features,limits} = adapter;
  return {vendor,architecture,id,description,features,limits,enabled:device.features};
};
`;
}

export async function replayAdapter(page) {
  const workers = page.workers().filter(w => new URL(w.url()).pathname === replay);
  if (workers.length !== 1) throw Error('Expected one active replay worker');
  const data = await workers[0].evaluate(() => globalThis.readStudyAdapter());
  if (!data?.vendor || !(data.architecture || data.id || data.description) ||
      !Array.isArray(data.features) || !Array.isArray(data.enabled) ||
      !(data.limits?.maxTextureDimension2D > 0))
    throw Error('Missing replay adapter identity');
  return createHash('sha256').update(JSON.stringify(data)).digest('hex');
}

// Compare the parsed measurements, excluding file names and trial stamps.
// Old completed ledgers lack the adapter digest. Reject partial coverage
// or a change within a study, even between different treatment arms.
export function replayHistory(previous = []) {
  const seen = [...previous];
  let adapter;
  return (row,native) => {
    if (seen.some(old => isDeepStrictEqual(old,row))) throw Error('Duplicate replay');
    seen.push(row);
    if (native) return;
    const current = row.gpu?.adapterDigest;
    if (current !== undefined && (typeof current !== 'string' || !/^[0-9a-f]{64}$/.test(current)))
      throw Error('Invalid replay adapter digest');
    const identity = current ?? 'legacy';
    adapter ??= identity;
    if (adapter !== identity) throw Error('Changed replay adapter');
  };
}
