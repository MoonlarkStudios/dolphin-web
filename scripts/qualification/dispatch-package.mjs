// SPDX-License-Identifier: GPL-2.0-or-later
// Shared by both inline placement manifests. The caller supplies only the
// fixed implementation, never a recipe, training directory or probe heap.
import {digest,readAsset} from '../player-package.mjs';

const emitter = 'dispatch_exit.wasm';
const loader = 'dispatch-setup.js';

export function dispatchArtifact() {
  return {
    build:['-p','wasm-emitter','--example','dispatch_exit'],
    files:new Map([
      [emitter,'compiler/target/wasm32-unknown-unknown/release/examples/'+emitter],
      [loader,'scripts/qualification/'+loader],
      ['dispatch-exit.js','test/rust-regions/dispatch-exit.js'],
      ['fallback-layout.js','test/rust-regions/fallback-layout.js']
    ])
  };
}

function checkEmitter(bytes) {
  const module = new WebAssembly.Module(bytes);
  const expected = [['memory','memory'],['function','emit'],['function','output_ptr'],
    ['global','__data_end'],['global','__heap_base']];
  const exports = WebAssembly.Module.exports(module);
  if (WebAssembly.Module.imports(module).length || exports.length !== expected.length ||
      expected.some(([kind,name]) => !exports.some(e => e.kind === kind && e.name === name)))
    throw Error('Unexpected dispatch compiler ABI');
  // A timing guard for state.pc == 4 branches to local function 3.
  // Supplying a probe pointer in this mode must fail.
  const {emit,output_ptr,memory} = new WebAssembly.Instance(module).exports;
  const guard = Buffer.from('20002802004104460440200012030b','hex');
  if (emit.length !== 5 || output_ptr.length !== 0 || emit(2,0,8,4,3) !== 0 ||
      emit(2,0,0,4,3) !== guard.length ||
      !guard.equals(new Uint8Array(memory.buffer,output_ptr(),guard.length)))
    throw Error('Unexpected dispatch compiler output');
}

function replace(source,anchor,replacement) {
  const parts = source.split(anchor);
  if (parts.length !== 2) throw Error('Unexpected dispatch hook');
  return parts.join(replacement);
}

export function dispatchHooks(source) {
  const map = '  const entryOwner = new Map();';
  const code = '  section(out, 10, code);';
  if (source.indexOf(map) >= source.indexOf(code)) throw Error('Unexpected dispatch hook order');
  const patched = replace(source,map,
    '  if (labDispatch) fragments = labDispatch.patch(fragments,{helpers,pcOffset,chain});\n'+map);
  // The unmodified assembler has no extra wrapper bodies. Its complete
  // code payload already includes the vector count and all body lengths.
  return "import {labDispatch} from '../placement/setup.js';\n"+
    replace(patched,code,'  labDispatch?.record(FIRST,entryOwner,code.length);\n'+code);
}

export function dispatchAssets(assets,gpu,files) {
  const spec = dispatchArtifact().files;
  if (files.size !== spec.size || [...spec.keys()].some(name => !files.has(name)))
    throw Error('Unexpected dispatch assets');
  const bytes = files.get(emitter);
  checkEmitter(bytes);
  if ([...spec].some(([name,path]) => !readAsset(path).equals(files.get(name))))
    throw Error('Dispatch assets changed before publication');
  const assembler = gpu+'devices/aot-region-module.js';
  const shared = new Map(assets);
  shared.set(assembler,Buffer.from(dispatchHooks(assets.get(assembler).toString())));
  const setup = replace(files.get(loader).toString(),'DISPATCH_EMITTER_SHA256',digest(bytes));
  for (const [name,data] of files)
    shared.set(gpu+'placement/'+name,name === loader ? Buffer.from(setup) : data);
  return shared;
}
