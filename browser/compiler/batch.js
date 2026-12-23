// SPDX-License-Identifier: GPL-2.0-or-later
// The worker can edit the body and move offsets. Only the assembler owns
// relocation kinds, targets, heap identity and the public entry table.
const maxBytes = 262144;

function checkWindow(job, length) {
  const {buffer, ptr, sites, relocs} = job;
  const end = ptr + length, limit = sites + 4 * relocs.length;
  if (ptr <= 0 || sites <= 0 || sites % 4 || end > buffer.byteLength ||
      limit > buffer.byteLength || (relocs.length && sites < end && ptr < limit))
    throw Error('Invalid compiler buffers');
}

function read(job, ptr, sites) {
  if (!job || job.ptr) throw Error('Unexpected compiler read');
  const {code, relocs, buffer} = job;
  const order = job.sorted ? null :
    Array.from(relocs.keys()).sort((a,b) => relocs[a].offset - relocs[b].offset);
  Object.assign(job,{ptr,sites,order});
  checkWindow(job,code.length);
  new Uint8Array(buffer,ptr,code.length).set(code);
  const offsets = new Uint32Array(buffer,sites,relocs.length);
  for (let i = 0; i < relocs.length; ++i) offsets[i] = relocs[order ? order[i] : i].offset;
}

function publish(job, ptr, length, sites, loads, adds, probe, branches, guards, tables,
  forwarded, repeats, carried, words, edges, escapes, swaps) {
  if (!job?.ptr || ptr !== job.ptr || sites !== job.sites || length <= 0 ||
      probe <= 0 || probe >= length || forwarded || words || edges || escapes || swaps)
    throw Error('Invalid compiler publication');
  checkWindow(job,length);
  const {code,relocs,buffer,order,previous} = job;
  const changes = [guards, loads + adds, branches, repeats, tables];
  const stage = changes.findIndex(n => n > 0);
  const saved = job.output.length - length;
  if (stage < job.next || job.output.length > maxBytes ||
      [guards,loads,adds,branches,repeats,tables,carried].some(n => n < 0) ||
      changes.some((n,i) => n && i !== stage) ||
      (tables && (tables < 6 || tables > 64)) || carried > 32 * repeats ||
      (repeats ? repeats > 64 || -saved < 5 * repeats || -saved > 18 * repeats :
        7 * loads + 3 * adds + 6 * branches + guards + tables > saved))
    throw Error('Inconsistent compiler stage');
  const bytes = new Uint8Array(buffer,ptr,length);
  if ((guards && bytes[probe] !== 0x20) || (branches && bytes[probe] !== 0x0c) ||
      (tables && bytes[probe] !== 0x0e) || (repeats && (![0x0c,0x0d].includes(bytes[probe]) ||
        bytes[probe + 1] !== 0 || bytes[probe + 2] !== 0x0b)))
    throw Error('Invalid compiler instruction');

  // Each pass only inserts or only deletes. Duplicates must move together.
  const offsets = new Uint32Array(buffer,sites,relocs.length);
  let prior = -1, last = -1, shift = 0;
  for (let i = 0; i < relocs.length; ++i) {
    const original = relocs[order ? order[i] : i].offset;
    const from = previous ? previous[i] : original;
    const to = offsets[i], delta = repeats ? to - from : from - to;
    if (to >= length || bytes[to] !== code[original] || delta < shift ||
        delta > Math.abs(saved) || (prior === from ? to !== last : to <= last))
      throw Error('Invalid compiler relocation');
    prior = from;
    last = to;
    shift = delta;
  }
  job.next = stage + 1;
  job.mask |= 1 << stage;
  job.previous = offsets.slice();
  job.output = bytes.slice();
}

// One private instance per planner. Never retain worker views past a
// callback or reuse a trapped instance, including after a partial result.
export function createBatch(module) {
  let job, retired = false;
  const region = {
    read:(...args) => read(job,...args),
    publish:(...args) => publish(job,...args)
  };
  const {memory,batch_v1:batch} = new WebAssembly.Instance(module,{region}).exports;
  const buffer = memory.buffer;
  if (!(buffer instanceof ArrayBuffer) || batch.length !== 2) throw Error('Invalid compiler ABI');
  return fragment => {
    const {code,relocs} = fragment;
    if (retired || job || !(code instanceof Uint8Array) || !code.length || code.length > maxBytes ||
        !Array.isArray(relocs) || relocs.length > 16384) return fragment;
    // Dolphin usually emits sites in address order. Only build a permutation
    // on an inversion. Equal offsets keep their original relative order.
    let sorted = true, last = -1;
    for (let i = 0; i < relocs.length; ++i) {
      const offset = relocs[i]?.offset;
      if (!Number.isInteger(offset) || offset < 0 || offset >= code.length) return fragment;
      if (offset < last) sorted = false;
      last = offset;
    }
    job = {buffer,code,relocs,sorted,output:code,mask:0,next:0};
    try {
      const mask = batch(code.length,relocs.length);
      if (!job.ptr || memory.buffer !== buffer || mask !== job.mask)
        throw Error('Incomplete region rewrite');
      if (!mask) return fragment;
      const moved = new Array(relocs.length);
      for (let i = 0; i < relocs.length; ++i) {
        const index = job.order ? job.order[i] : i;
        moved[index] = {...relocs[index],offset:job.previous[i]};
      }
      return {...fragment,code:job.output,relocs:moved};
    } catch (error) {
      retired = true;
      throw error;
    } finally {
      job = undefined;
    }
  };
}
