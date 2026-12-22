// SPDX-License-Identifier: GPL-2.0-or-later
// Analysis-link only. The caller must supply claimed owners of one
// module, installed and invalidated as a unit. No cross-module handles.
import {fragmentBinder, transfer} from './expressions.js';
import {insertRegisterPrefix} from './register-save.js';

const layout = new Map([[0x48270000,0x225b3795],[0xc8270000,0x9ad4b883]]);

export const registerArms = Object.freeze({
  A:'separate',B:'joint',C:'scalar',D:'lanes',P:'scalarProbe',H:'lanesProbe'
});
export const registerModes = Object.freeze(Object.values(registerArms));
export const runProbe = mode => mode === registerArms.P || mode === registerArms.H;
export const usesLanes = mode => mode === registerArms.D || mode === registerArms.H;

// Rust checks the PowerPC shape. Bind it independently to the analyzer's
// precise stops, instruction costs and exception annotations. All owners
// must have a complete single-block source, including the return itself.
function packetMatches(packet,words,tail) {
  if (packet[7] !== 1 || packet[9] !== packet[2]+4*words.length ||
      packet[10] !== words.length || packet[11] !== (tail ? 4 : 0) || packet[12] !== words.length)
    return false;
  for (const [i,word] of words.entries()) {
    const at = 13+12*i, branch = tail && i === words.length-1;
    const reg = 1 << (word >>> 21 & 31), store = word >>> 26 === 36;
    const reads = branch ? 0 : ((1 << 11) | (store ? reg : 0)) >>> 0;
    const writes = branch || store ? 0 : reg >>> 0;
    if (packet[at+2] !== 1 || packet[at+3] !== (branch ? 0x942 : 0x944) ||
        packet[at+4] !== 0xffffffff || packet[at+5] !== reads || packet[at+6] !== writes ||
        packet[at+9] || packet[at+10] || packet[at+11] !== Number(branch)) return false;
  }
  return true;
}

function prefix(buffer,at,length) {
  if (length <= 12 || length > 4108) throw Error('Invalid register run output');
  const header = new DataView(buffer,at,12);
  const heap = header.getUint32(0,true), hot = header.getUint32(4,true), locals = header.getUint32(8,true);
  const bytes = new Uint8Array(buffer,at+12,length-12).slice();
  if (locals !== 2 || hot < 2 || heap !== hot+1 || heap+5 >= bytes.length ||
      bytes[0] !== 2 || bytes[1] !== 64 || bytes.at(-1) !== 11 ||
      ![65,128,128,128,128,0].every((b,i) => bytes[hot+i] === b))
    throw Error('Invalid register run offsets');
  return {prefix:bytes,heap,hot,locals,fallback:bytes.length,calls:[]};
}

export function registerRunCompiler(module,host,lanes = false) {
  const scan = transfer(module,'region','publish','register_run_slot_v1',2,(buffer,at,length) => {
    if (length !== 16 || at % 4) throw Error('Invalid register run slot');
    return new Uint32Array(buffer,at,4).slice();
  });
  const emit = transfer(module,'region','publish',lanes ? 'register_run_lanes_v1' : 'register_run_v1',3,prefix);

  return function compile(jobs,fragments,claimed = fragments) {
    if (!Array.isArray(jobs) || !Array.isArray(fragments) || !Array.isArray(claimed) ||
        jobs.length < 2 || jobs.length > 18 || fragments.length !== jobs.length ||
        claimed.length !== jobs.length) return null;
    const singles = jobs.length-1;
    const first = jobs[0]?.entry;
    if (!Number.isInteger(first) || first < 0x80000000 || first >= 0x81800000) return null;
    const members = [];
    for (let i=0;i<jobs.length;++i) {
      const job = jobs[i], tail = i === singles, owner = fragments[i];
      if (job?.entry !== first+4*i || !owner || job.fragment?.entry !== job.entry ||
          owner.entry !== job.entry || owner.entries?.length !== 1 || owner.entries[0] !== job.entry ||
          !job.words || (tail ? job.words.length < 2 : job.words.length !== 1) ||
          job.entry+4*job.words.length > 0x81800000) return null;
      const bind = fragmentBinder({...host,source:false},(original,packet,words,args,resolve,live) => {
        if (args[1] !== 0x72c00025 || layout.get(args[2]) !== args[3] ||
            original.entries.length !== 1 || !packetMatches(packet,words,tail) ||
            original.relocs.filter(r => r.kind === 'dispatch').length !== 1 ||
            original.relocs.some(r => r.kind === 'dispatch' && r.offset !== original.code.length-32))
          return null;
        const slot = ({code}) => {
          const row = scan(code,code.length,Number(tail));
          return row && row[0] === job.entry && row[1] >= 19 && row[2] === words.length &&
            row[3] > row[1] && row[3] < code.length ? row[1] : null;
        };
        const start = slot(original);
        if (!start) return null;
        const {final,current} = resolve();
        if (final !== original && slot(final) !== start) return null;
        return {start,words,final,current,live};
      });
      const part = bind(job,job.words)?.(claimed[i],owner);
      if (!part || (i && (part.final.layout !== members[0].final.layout ||
          part.final.heapBases.some((b,k) => b !== members[0].final.heapBases[k])))) return null;
      members.push(part);
    }
    const words = Uint32Array.from(members.flatMap(m => Array.from(m.words)));
    if (words.length > 19) return null;
    const result = fragments.slice(), edits = [];
    for (let i=0;i<singles;++i) {
      const {start,final} = members[i];
      const body = emit(words.subarray(i),words.length-i,final.entry,singles-i);
      const patch = body && insertRegisterPrefix(final,start,body);
      if (!patch) return null;
      const {code,relocs} = patch.fragment;
      result[i] = {...fragments[i],code,relocs};
      edits.push({pc:final.entry,start,hot:patch.hot,fallback:patch.fallback});
    }
    // An earlier owner can become stale while a later packet is being
    // verified. Check both copies, then reread the contiguous source as
    // one span. Dolphin still verifies every hash on installation.
    if (!members.every(m => m.live() && m.current())) return null;
    const now = host.readWords(first,words.length);
    return now?.length === words.length && words.every((w,i) => w === now[i]) ?
      {fragments:result,edits} : null;
  };
}
