// SPDX-License-Identifier: GPL-2.0-or-later
// Disposable local diagnostic only. Atomic increments perturb the CPU and
// generated layout. Never treat this launch as a timing or package sample.
import {installProbe} from './probe.mjs';

const sessions = new WeakMap();
const names = ['hot','cold','interpreted','fallback','rewritten'];
const prefix = 'data/cores/dolphin-webgpu/compiler/';

function requireCheck(ok) {
  if (!ok) throw Error('Invalid execution marker session');
}

// Serialized into the local planner module. One allocation lives as long as
// its core because previously installed functions keep these addresses.
export function bindExecution(core) {
  const key = '__dolphinRcExecution';
  const state = globalThis[key] ??= {core,bindings:0};
  function check(ok) {
    if (!ok) {
      state.failed = true;
      throw Error('Invalid execution marker');
    }
  }
  check(++state.bindings === 1);
  const ptr = core._malloc(40) >>> 0;
  const buffer = core.HEAPU8.buffer;
  check(buffer instanceof SharedArrayBuffer && ptr && !(ptr%8) && ptr+40 <= buffer.byteLength);
  const counters = new BigUint64Array(buffer,ptr,5);
  counters.fill(0n);
  state.read = () => {
    check(!state.failed && buffer === core.HEAPU8.buffer && state.bindings === 1);
    return Array.from({length:5},(_,i) => Number(Atomics.load(counters,i)));
  };
  const hits = Array.from({length:5},(_,i) => {
    // i32.const 0, i64.const 1, i64.atomic.rmw.add, drop.
    const bytes = [0x41,0,0x42,1,0xfe,0x1f,3];
    let at = ptr+8*i;
    do {
      bytes.push((at & 127) | (at > 127 ? 128 : 0));
      at >>>= 7;
    } while (at);
    return [...bytes,0x1a];
  });

  function mark({code,relocs,executionSites,...rest},direct) {
    const at = (start,bytes) => bytes.every((b,i) => code[start+i] === b);
    let sites;
    if (direct) {
      // The successful and interpreted returns branch out of $original.
      // Only the failed guard enters the actual retained C++ instructions.
      check(executionSites?.length === 4);
      const [hot,cold,interpreted,fallback] = executionSites;
      check(at(interpreted,[32,0,32,58]) && interpreted < cold && cold+1 === hot &&
        at(cold,[5,11]) && hot < fallback && at(fallback-3,[12,2,11]));
      sites = [[interpreted,2],[cold,1],[hot,0],[fallback,3]];
    } else {
      // Count entry into a rewritten function, including any outer guard
      // refusal. Do not count a fragment also replaced by direct Rust.
      check(!executionSites && at(0,[9,3,127,2,126,1,124,1,127,32,127,16,124,3,127,4,123]) &&
        [2,3].includes(code[17]) && at(18,[127,32,0]));
      sites = [[19,4]];
    }
    const size = sites.reduce((n,[,i]) => n + hits[i].length,code.length);
    check(size <= 1 << 20);
    const output = new Uint8Array(size);
    let start = 0, added = 0;
    for (const [offset,i] of sites) {
      check(Number.isInteger(offset) && offset > start && offset < code.length);
      output.set(code.subarray(start,offset),start+added);
      output.set(hits[i],offset+added);
      start = offset;
      added += hits[i].length;
    }
    output.set(code.subarray(start),start+added);
    const moved = relocs.map(r => {
      let offset = r.offset;
      for (const [point,i] of sites) {
        if (point <= r.offset) offset += hits[i].length;
        else check(r.offset+(r.kind === 'hint' ? 1 : 5) <= point);
      }
      return {...r,offset};
    });
    return {...rest,code:output,relocs:moved};
  }
  return (claims,rewritten,final) => {
    check(!state.failed && buffer === core.HEAPU8.buffer &&
      claims.length === rewritten.length && claims.length === final.length);
    return final.map((f,i) => f === claims[i] ? f : mark(f,f !== rewritten[i]));
  };
}

function replace(source,anchor,replacement) {
  const parts = source.split(anchor);
  requireCheck(parts.length === 2);
  return parts.join(replacement);
}

function transform(name,source) {
  if (name === 'direct/emit.js') {
    source = replace(source,'return {code,relocs};',
      'return {code,relocs,markers:[hot,cold,interpreted,code.length]};');
    return replace(source,'return {...owner,code,relocs};',
      'return {...owner,code,relocs,executionSites:body.markers.map(i => start+4+i)};');
  }
  source = replace(source,'direct || undefined,options);',
    'direct || undefined,{...options,mark:(' + bindExecution + ')(core)});');
  source = replace(source,'{signal,assemble,stats}) {','{signal,assemble,stats,mark}) {');
  return replace(source,'const bytes = await assemble(final);',
    'const bytes = await assemble(mark(claims,rewritten,final));');
}

export async function installExecutionMarkers(page,playerOrigin,version,files) {
  requireCheck(!sessions.has(page));
  const verify = await installProbe(page,playerOrigin,version,files,prefix,['index.js','direct/emit.js'],transform);
  sessions.set(page,{verify});
}

export async function readExecutionMarkers(frame) {
  const session = sessions.get(frame.page());
  requireCheck(session);
  session.verify();
  const values = await frame.evaluate(() => {
    const state = globalThis.__dolphinRcExecution;
    if (state?.core === window.EJS_emulator.Module && state.bindings === 1)
      return state.read();
  });
  requireCheck(Array.isArray(values) && values.length === names.length &&
    names.every((_,i) => Number.isSafeInteger(values[i]) && values[i] >= (session.last?.[i] ?? 0)));
  session.last = values.slice();
  return Object.fromEntries(names.map((name,i) => [name,values[i]]));
}
