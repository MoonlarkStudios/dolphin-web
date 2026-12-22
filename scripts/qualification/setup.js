// SPDX-License-Identifier: GPL-2.0-or-later
// Private lab only. The verified player frame binds once before Start.
// Merely loading the optimizer must not load a profile or start a planner.
export let labPlacement, labDispatch;
let requested = false, pending;

// The inline adapter calls this only after verifying its worker bytes and
// live compiler key. Never transfer a claim or pipeline to another worker.
export function combinePlacement(pipeline) {
  const bind = pending;
  pending = undefined;
  if (!bind || labPlacement || typeof pipeline?.lower !== 'function' || typeof pipeline.report !== 'function') {
    labPlacement = labDispatch = undefined;
    throw Error('Invalid placement composition');
  }
  labPlacement = bind(pipeline);
  return labPlacement.lower;
}

// A pending batch on the baseline or assembly-worker path must fail before
// the optimizer can run with an empty optional binding.
export function checkPlacement() {
  if (requested && !labPlacement) {
    pending = undefined;
    throw Error('Missing placement composition');
  }
}

export async function preparePlacement({apply,data,batch = false,exit}) {
  if (requested || 'placementStudy' in window || typeof apply !== 'boolean' || typeof data !== 'string' ||
      typeof batch !== 'boolean' || (batch && !apply) || (exit !== undefined && !batch))
    throw Error('Invalid placement activation');
  requested = true;
  try {
    const prediction = exit === undefined ? undefined : structuredClone(exit);
    const profile = JSON.parse(data);
    const url = new URL('./region_placement.wasm',import.meta.url);
    const [{placement},{placementProof,placementBatch},{instance}] = await Promise.all([
      import('./placement.js'), import('./placement-proof.js'),
      WebAssembly.instantiateStreaming(fetch(url,{mode:'same-origin',credentials:'omit',redirect:'error'}))
    ]);
    const {placementTables} = await import('./placement-tables.js');
    const tables = () => placementTables(() => window.EJS_emulator.Module.HEAPU8);
    const bind = proof => placement(profile,apply,instance.exports,proof);
    if (batch) {
      // The emitter is optional. Bind it only after the inline adapter has
      // accepted this core and verified the cumulative worker.
      const activate = prediction !== undefined &&
        await (await import('./dispatch-setup.js')).prepareDispatch(prediction);
      pending = pipeline => {
        const study = placementBatch(bind,tables(),pipeline,false,tables());
        if (activate) {
          const exits = activate(window.EJS_emulator.Module);
          const {report,stableSnapshot} = exits;
          Object.defineProperty(window,'dispatchStudy',{value:Object.freeze({report,stableSnapshot})});
          labDispatch = exits;
        }
        return study;
      };
    } else labPlacement = bind(placementProof(tables()));
    // observePlan needs the activation flag before the adapter is attached.
    const report = async options => {
      checkPlacement();
      return labPlacement.report(options);
    };
    Object.defineProperty(window,'placementStudy',{value:Object.freeze({report})});
  } catch {
    pending = labPlacement = undefined;
    // A JSON parser error could contain an excerpt of the private input.
    throw Error('Placement activation failed');
  }
}
