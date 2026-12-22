// SPDX-License-Identifier: GPL-2.0-or-later
// Per-session binding for the two explicitly audited test links. Never
// persist modules containing process-local counters or helper operands.
export const gatherNames = ['write_u8','write_u16','write_u32'];
export const gatherBins = ['calls','port','crossing','append','burst','other','selected','mismatch','stats'];
const modes = ['probe','hits','timing','forward','control'];
const marked = mode => mode === 'hits' || mode === 'probe';
const rowBytes = gatherBins.length*8;
const extent = gatherNames.length*rowBytes;
const count = n => Number.isSafeInteger(n) && n >= 0;
const check = (ok,why) => { if (!ok) throw Error('Invalid gather '+why); };

function readBins(read) {
  return Object.fromEntries(gatherNames.map((name,i) => [name,
    Object.fromEntries(gatherBins.map((bin,j) => [bin,read(name,bin,i*gatherBins.length+j)]))]));
}

export function gatherDifference(before,after) {
  return readBins((name,key) => {
    const a = before?.[name]?.[key], b = after?.[name]?.[key];
    check(count(a) && count(b) && a <= b,'counter delta');
    return b-a;
  });
}

// The writer increments calls first and exactly one of the three
// outcomes last. A call already in progress at the first load can finish
// during the scan. Check every bin again after the outcomes agree so
// that we cannot accept a stale port or page-crossing count.
function trySnapshot(load) {
  for (let attempt=0;attempt<64;++attempt) {
    const rows = readBins((name,key,i) => load(i));
    if (gatherNames.every((name,i) => {
      const {calls,append,burst,other} = rows[name];
      return calls === append+burst+other &&
        gatherBins.every((bin,j) => rows[name][bin] === load(i*gatherBins.length+j));
    })) return rows;
  }
}

export function gatherSnapshot(load) {
  const rows = trySnapshot(load);
  if (!rows) throw Error('Unstable gather sample');
  return rows;
}

// While gameplay is advancing, a long burst or a descheduled producer
// can span a whole synchronous scan. Yield between attempts. Neither
// pause the emulator nor accept a partial record to make progress.
export async function stableGatherSnapshot(load,wait = () => new Promise(r => setTimeout(r,4))) {
  for (let i=0;i<64;++i) {
    const rows = trySnapshot(load);
    if (rows) return rows;
    await wait();
  }
  return gatherSnapshot(load);
}

export function bindGather(core,mode,compiler,link) {
  const memory = core.HEAPU8.buffer;
  check([1,2].includes(link) && modes.includes(mode) && memory instanceof SharedArrayBuffer &&
    memory.byteLength === 24576*65536 && typeof core._DolphinWeb_AotAnalysisForTest === 'function' &&
    !WebAssembly.Module.imports(compiler).length,'core');
  const {exports:rust} = new WebAssembly.Instance(compiler);
  // The installed modules own this allocation until the isolated session
  // is destroyed. A single block keeps the three fixed records disjoint.
  const at = marked(mode) ? core._malloc(extent) >>> 0 : 0;
  check(!marked(mode) || (at && !(at%8) && at+extent <= memory.byteLength),'allocation');
  const counters = at && new BigUint64Array(memory,at,extent/8);
  if (counters) counters.fill(0n);
  function snapshot(read = gatherSnapshot) {
    check(counters,'unmarked snapshot');
    return read(i => Number(Atomics.load(counters,i)));
  }

  const cache = new Map(), roster = [];
  let modules = 0, helpers = 0, sites = 0, bytes = 0, added = 0;
  function body(i,index,which) {
    const key = [i,index,which].join('/');
    if (!cache.has(key)) {
      const n = rust.emit(link,1<<i,index,modes.indexOf(which),marked(which) ? at+i*rowBytes : 0);
      check(n > 0 && n <= 2048,'emission');
      cache.set(key,new Uint8Array(rust.memory.buffer,rust.output_ptr(),n).slice());
    }
    return cache.get(key);
  }

  // Record the candidate without counters even when assembling the
  // unmodified control. Verify the same import roster and candidate
  // across diagnostics and timings. Only the assembler assigns indexes.
  function prepare(names,signatures,first) {
    const privateBodies = [], redirects = new Map(), row = [];
    for (const [index,name] of names.entries()) {
      const i = gatherNames.indexOf(name);
      if (i < 0) continue;
      const {params,results} = signatures[name];
      check(params.length === 3 && params.every(p => p === 'i32') && !results.length,'signature');
      row.push([i,index,0]);
      if (mode === 'control') continue;
      redirects.set(index,first+privateBodies.length);
      privateBodies.push({index,code:body(i,index,mode)});
    }
    const counts = new Map(row.map(item => [item[1],item]));
    function resolve(index) {
      const item = counts.get(index);
      if (item) ++item[2];
      return redirects.get(index) ?? index;
    }
    function record(size,growth) {
      check(count(size) && size > growth && count(growth) &&
        (growth > 0) === !!privateBodies.length && row.every(item => item[2] > 0),'module');
      roster.push([first,row]);
      ++modules;
      helpers += row.length;
      sites += row.reduce((n,item) => n+item[2],0);
      bytes += size;
      added += growth;
    }
    return {privateBodies,resolve,record};
  }

  async function report() {
    check(modules && helpers && sites,'empty study');
    const active = new Map();
    for (const [,row] of roster) for (const [i,index] of row)
      active.set(i+'/'+index,Array.from(body(i,index,'timing')));
    const proof = new TextEncoder().encode(JSON.stringify([roster,[...active]]));
    const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',proof)),
      b => b.toString(16).padStart(2,'0')).join('');
    return {mode,link,modules,helpers,sites,bytes,added,digest};
  }
  return {prepare,snapshot,stableSnapshot:() => snapshot(stableGatherSnapshot),report};
}
