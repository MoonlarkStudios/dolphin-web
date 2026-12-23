// SPDX-License-Identifier: GPL-2.0-or-later
// The compiler has its own memory. Only bounded copies cross these four
// synchronous imports. A trap or broken ABI retires the session in index.js.
const pad = [128,128,128,128,0];
const maxCode = 262144;
function check(ok) {
  if (!ok) throw Error('Invalid direct compiler result');
}

function worker(module) {
  let job;
  function read(Type,ptr,count) {
    check(ptr > 0 && job?.source instanceof Type && !job.read && count === job.source.length);
    new Type(buffer,ptr,count).set(job.source);
    job.read = true;
  }
  function publish(Type,ptr,length) {
    check(ptr > 0 && job?.source instanceof Type && job.read && !job.result);
    if (Type === Uint8Array) {
      check(length === 2);
      job.result = new Uint32Array(buffer,ptr,4).slice();
    } else {
      check(length > 20 && length <= 65536);
      job.result = new Uint8Array(buffer,ptr,length).slice();
    }
  }
  const {memory,paired_slot_v1:scan,paired_body_v1:emit} = new WebAssembly.Instance(module,{
    census:{read:(p,n) => read(Uint8Array,p,n),sites:(p,n) => publish(Uint8Array,p,n)},
    guard:{read:(p,n) => read(Uint32Array,p,n),publish:(p,n) => publish(Uint32Array,p,n)}
  }).exports;
  const {buffer} = memory;
  check(buffer instanceof ArrayBuffer && scan.length === 1 && emit.length === 2);
  return (source,entry) => {
    check(!job);
    job = {source};
    const ok = entry === undefined ? scan(source.length) : emit(source.length,entry);
    check(job.read && ok === Number(!!job.result) && memory.buffer === buffer);
    const {result} = job;
    job = undefined;
    return result;
  };
}

// Verify the heap and each helper placeholder before exposing any bytes
// to the assembler. Only these two helper names may be introduced.
function prefix(packet,words,ram) {
  const view = new DataView(packet.buffer,packet.byteOffset,packet.byteLength);
  const field = i => view.getUint32(4*i,true);
  const count = field(0), heap = field(1), hot = field(2), cold = field(3), interpreted = field(4);
  const calls = words.length-1;
  check(count === calls+words.reduce((n,w) => n+Number(w>>>26 === 4),0));
  const code = packet.subarray(4*(5+count));
  const site = (i,op) => code[i-1] === op && pad.every((byte,j) => code[i+j] === byte);
  check(interpreted > 0 && interpreted < heap && heap+5 < cold && cold < hot &&
    site(heap,0x41) && code[cold] === 5 && code[hot] === 11 && code.at(-1) === 11);
  code.set([128|(ram&127),128|(ram>>>7&127),128|(ram>>>14&127),128|(ram>>>21&127),(ram>>28)&127],heap);
  const relocs = [{kind:'heap',name:'ram_base',form:'const',offset:heap}];
  let last = interpreted;
  for (let i=0;i<count;++i) {
    if (i === calls) last = heap+5;
    const offset = field(5+i);
    check(offset > last && offset+5 < (i < calls ? heap : cold) && site(offset,0x10));
    relocs.push({kind:'import',name:i < calls ? 'interpret' : 'fp',offset});
    last = offset+5;
  }
  return {code,relocs};
}

// Insert after the original entry guards. The local numbers and branch
// depths of the original implementation stay intact on every refusal.
function prepend(owner,start,body) {
  const before = owner.code;
  const length = before.length+4+body.code.length;
  if (length > maxCode) return;
  const code = new Uint8Array(length);
  code.set(before.subarray(0,19));
  code[0] = 11;
  code[17] = 3; // additional i32 RAM local 65
  code.set([32,0x7b,30,0x7f],19); // v128 FPRs and checked i32 offsets
  code.set(before.subarray(19,start),23);
  code.set(body.code,start+4);
  code.set(before.subarray(start),start+4+body.code.length);
  const relocs = [];
  for (const r of owner.relocs) {
    const end = r.offset+(r.kind === 'hint' ? 1 : 5);
    if (r.offset < 19 || end > before.length || (r.offset < start && end > start)) return;
    relocs.push({...r,offset:r.offset+4+(r.offset >= start ? body.code.length : 0)});
  }
  for (const r of body.relocs) relocs.push({...r,offset:r.offset+start+4});
  return {...owner,code,relocs};
}

export function pairedEmitter(module) {
  const run = worker(module);
  function slot({entry,code},count) {
    if (!(code instanceof Uint8Array) || !(code.buffer instanceof ArrayBuffer) ||
        code.length < 132 || code.length > maxCode) return;
    const proof = run(code);
    if (!proof) return;
    const [pc,start,cycles,end] = proof;
    if (pc === entry && start >= 19 && start < end && end < code.length && cycles === count)
      return start;
  }
  return (original,lowered,words) => {
    const start = slot(original,words.length);
    if (!start || (lowered !== original && slot(lowered,words.length) !== start)) return;
    const packet = run(words,original.entry);
    if (packet) return prepend(lowered,start,prefix(packet,words,original.heapBases[0]));
  };
}
