// SPDX-License-Identifier: GPL-2.0-or-later
// Compare independently linked, read-only estimate tables for offline
// replay. Never instantiate a captured module. Only the pinned analysis
// core's data initializer can run. No integration, save or guest imports.
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {isDeepStrictEqual as same} from 'node:util';
import {placementTables} from './placement-tables.js';

function check(ok) {
  if (!ok) throw Error('Unverified linked estimate tables');
}

// Match the existing gather experiment's audited player link. The
// shared-memory build uses passive segments initialized at instantiation.
export function analysisHeap() {
  let heap;
  return () => {
    if (heap) return heap;
    const bytes = readFileSync('emulatorjs-build/guest/region-analysis/dolphin_libretro.wasm');
    check(createHash('sha256').update(bytes).digest('hex') ===
      'a66e34b260ad5d91162cb482254420b2c207e6fef5a340c16dd455ebdef1892f');
    const module = new WebAssembly.Module(bytes);
    const memory = new WebAssembly.Memory({initial:24576,maximum:24576,shared:true});
    const imports = {env:{memory}};
    for (const {module:namespace,name,kind} of WebAssembly.Module.imports(module)) {
      if (kind === 'memory') {
        check(namespace === 'env' && name === 'memory');
        continue;
      }
      check(kind === 'function');
      (imports[namespace] ??= {})[name] = () => { throw Error('Unexpected analysis import'); };
    }
    new WebAssembly.Instance(module,imports);
    heap = new Uint8Array(memory.buffer);
    return heap;
  };
}

// Only accept the two existing, instruction-specific placement proofs.
// Verify the 32 coefficient pairs at each link's own address. Both
// sides retain the original operand width. Compare every other byte.
export async function checkEstimateRelocations({code,retained},standalone,player) {
  if (same(code,retained)) return {fres:0,frsqrte:0};
  const a = placementTables(standalone), b = placementTables(player);
  const left = a.copy(Uint8Array.from(code),code.length);
  const right = b.copy(Uint8Array.from(retained),retained.length);
  check(left && right && same(left,right));
  const sites = await a.verify();
  check(same(sites,await b.verify()));
  return sites;
}
