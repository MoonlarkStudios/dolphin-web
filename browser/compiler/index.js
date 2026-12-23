// SPDX-License-Identifier: GPL-2.0-or-later
import {createBatch} from './batch.js';
import {createDirect} from './direct/index.js';

const digests = /* worker digests */ {};
const layouts = new Map([[0x48270000,0x225b3795],[0xc8270000,0x9ad4b883]]);

async function load(name, signal) {
  const url = new URL('./' + name + '-worker.wasm',import.meta.url);
  const response = await fetch(url,{signal,mode:'same-origin',credentials:'omit',redirect:'error'});
  if (!response.ok) throw Error('Compiler unavailable');
  const bytes = await response.arrayBuffer();
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256',bytes));
  if (Array.from(hash,b => b.toString(16).padStart(2,'0')).join('') !== digests[name])
    throw Error('Compiler identity mismatch');
  return WebAssembly.compile(bytes);
}

export async function loadCompiler(key, signal) {
  if (key.compilerVersion !== 0x72e00025 || !layouts.has(key.codegenMask) ||
      layouts.get(key.codegenMask) !== key.layout) throw Error('Unrecognized translator');
  const [batch,paired] = await Promise.all([load('region',signal),
    key.codegenMask === 0x48270000 && load('paired',signal)]);
  return (core,options) => {
    const direct = paired && createDirect(core,key,paired,options);
    return composeCompiler(createBatch(batch),direct || undefined,options);
  };
}

// Compilation is speculative. No entry claims, helper bindings or core
// memory are transferred to the compiler. A rejected edit retries the
// exact C++ inputs once through the same assembler.
export function composeCompiler(lower,direct,{signal,assemble,stats}) {
  const pending = new WeakMap();
  let retired = false;
  return {
    capture:direct?.capture,
    remember:direct?.remember,
    async assemble(claims) {
      signal.throwIfAborted();
      if (retired) return assemble(claims);
      try {
        const rewritten = claims.map(lower);
        const final = direct?.lower(claims,rewritten) ?? rewritten;
        if (final.some((f,i) => f !== claims[i])) {
          const bytes = await assemble(final);
          signal.throwIfAborted();
          if (!WebAssembly.validate(bytes)) throw Error('Rejected compiler output');
          pending.set(bytes,{
            rewritten:rewritten.filter((f,i) => f !== claims[i]).length,
            direct:final.filter((f,i) => f !== rewritten[i]).length
          });
          return bytes;
        }
      } catch {
        signal.throwIfAborted();
        retired = true;
        ++stats.fallbacks;
      }
      return assemble(claims);
    },
    queued(bytes) {
      const counts = pending.get(bytes);
      if (!counts) return;
      pending.delete(bytes);
      stats.rewritten += counts.rewritten;
      stats.direct += counts.direct;
    }
  };
}
