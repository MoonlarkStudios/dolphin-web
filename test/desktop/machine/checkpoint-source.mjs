// SPDX-License-Identifier: GPL-2.0-or-later
// Private offline analysis. Reconstruct only the instruction windows in
// the requested group. Never write the expanded checkpoint or its words.
import {createHash} from 'node:crypto';
import {readFileSync,statSync} from 'node:fs';
import {fixtures,snapshot} from '../../playback-suite.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const mem1 = 0x80000000, size = 24 << 20;
function check(ok) {
  if (!ok) throw Error('Unverified checkpoint source');
}

async function payload(source,file) {
  // The upstream verifier discards its decoded buffer. Expose that one
  // local at its validated return, keeping all format and size checks.
  const parser = readFileSync(new URL('src/memcard.js',source),'utf8');
  check(hash(parser) === 'fecaa4c603700cf6000ef9030e189e1e311d63afd6efbb36057d1e92d7fa0d65');
  const anchor = 'return { ...header, compression: "lz4", payloadBytes: size };';
  check(parser.split(anchor).length === 2);
  const adapter = Buffer.from(parser.replace(anchor,'return out;')).toString('base64');
  const {validateSaveStateData,MAX_STATE_BYTES} = await import('data:text/javascript;base64,'+adapter);
  check(statSync(file).size <= MAX_STATE_BYTES);
  const data = validateSaveStateData(readFileSync(file));
  check(data instanceof Uint8Array && data.length >= size);
  return Buffer.from(data.buffer,data.byteOffset,data.byteLength);
}

// The payload also contains unrelated memory. Require a unique anchor
// from the first sampled function and then compare every observed word
// against a single big-endian MEM1 view. Reject conflicts and aliases.
export function checkpointSource(data,samples,group) {
  check(Buffer.isBuffer(data) && data.length >= size && samples.length && group.length);
  const words = new Map();
  for (const body of samples) for (const [pc,w] of body.ops ?? []) {
    check(Number.isSafeInteger(pc) && !(pc%4) && pc >= mem1 && pc+4 <= mem1+size &&
      Number.isSafeInteger(w) && w >= 0 && w <= 0xffffffff && (!words.has(pc) || words.get(pc) === w));
    words.set(pc,w);
  }
  const entry = samples[0].entry;
  const anchor = Buffer.alloc(32);
  for (let i=0;i<anchor.length;i+=4) {
    check(words.has(entry+i));
    anchor.writeUInt32BE(words.get(entry+i),i);
  }
  const at = data.indexOf(anchor), base = at-(entry-mem1);
  check(at >= 0 && data.indexOf(anchor,at+1) === -1 && base >= 0 && base+size <= data.length);
  const read = pc => data.readUInt32BE(base+(pc-mem1));
  for (const [pc,w] of words) check(read(pc) === w);
  let gaps = 0;
  const ranges = group.map(({ops,entries}) => {
    const start = entries[0], seen = new Set();
    let end = start;
    check(Number.isSafeInteger(start) && start >= mem1 && !(start%4) && ops.length);
    for (const [pc,w] of ops) {
      check(Number.isSafeInteger(pc) && pc >= start && !(pc%4) && pc+4 <= mem1+size &&
        pc < start+256*4 && read(pc) === w);
      seen.add(pc);
      end = Math.max(end,pc+4);
    }
    check(seen.has(start));
    const count = (end-start)/4;
    gaps += count-seen.size;
    return Array.from({length:count},(_,i) => read(start+4*i));
  });
  return {matched:words.size,gaps,ranges};
}

export async function recoverSource(source,inputs,{control,group}) {
  const fixture = fixtures(inputs).get(control.row.scene);
  const verify = () => {
    const files = fixture();
    check(hash(JSON.stringify(files.map(snapshot))) === control.row.inputs);
    return files[1];
  };
  const bytes = await payload(source,verify());
  verify();
  return checkpointSource(bytes,control.profile.bodies,group);
}
