// SPDX-License-Identifier: GPL-2.0-or-later
// Check an opt-in unmodified browser profile. Emit only fixed categories.
import {pathToFileURL} from 'node:url';
import {load} from './compare.mjs';
import {browserWeights} from './weights.mjs';

const close = (a,b) => Math.abs(a-b) < 0.001;
const integer = ['WriteU8','WriteU16','WriteU32'];
const writes = ['mmuWrite','mmuWriteHardware','mmuMemcheck'];

function cells(p) {
  const out = new Map();
  let samples = 0, ms = 0;
  for (const c of p.memoryHelpers) {
    const id = c.entry+'/'+c.leaf;
    if (out.has(id) || !Number.isFinite(c.ms) || c.ms < 0 ||
        !Number.isSafeInteger(c.samples) || c.samples <= 0) throw Error('Invalid helper evidence');
    out.set(id,c);
    samples += c.samples;
    ms += c.ms;
  }
  if (!close(ms,p.estimatedMs.memory) || samples > p.samples)
    throw Error('Memory helper totals disagree');
  return out;
}

export function memoryCosts({all,periods}) {
  const {cpuProfile:p,cpuMs} = all;
  const whole = cells(p), parts = new Map();
  for (const period of periods) {
    for (const [id,c] of cells(period.all.cpuProfile)) {
      const part = parts.get(id) ?? {ms:0,samples:0};
      part.ms += c.ms;
      part.samples += c.samples;
      parts.set(id,part);
    }
  }
  if (whole.size !== parts.size || !(cpuMs > 0)) throw Error('Missing helper periods');
  const totals = {gather:0,WriteU8:0,WriteU16:0,WriteU32:0,remainder:0};
  for (const [id,c] of whole) {
    const part = parts.get(id);
    if (!part || c.samples !== part.samples || !close(c.ms,part.ms))
      throw Error('Different helper periods');
    if (c.leaf === 'gatherUpdate') totals.gather += c.ms;
    else if (integer.includes(c.entry) && (c.entry === c.leaf || writes.includes(c.leaf)))
      totals[c.entry] += c.ms;
    else totals.remainder += c.ms;
  }
  return Object.fromEntries(Object.entries({...totals,all:p.estimatedMs.memory,
    region:p.estimatedMs.chain+p.estimatedMs.regionControl}).map(([k,v]) => [k,100*v/cpuMs]));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.length !== 3) throw Error('Expected BROWSER_DIR');
  let identity;
  for (const scene of 'ABCDE') {
    const {guest,profile,row} = load(process.argv[2],'browser',scene);
    const config = JSON.stringify([row.build,row.result.browser,row.cpus,row.siblings]);
    identity ??= config;
    if (identity !== config) throw Error('Inconsistent browser settings');
    browserWeights(profile,guest.thread);
    console.log(JSON.stringify({scene,...memoryCosts(guest.thread)}));
  }
}
