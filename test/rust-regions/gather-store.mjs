// SPDX-License-Identifier: GPL-2.0-or-later
// Test-only. The Rust emitter reads private offsets in these exact links.
// Re-audit the MMU, write imports and System constructor after any relink.
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {bindGather} from './gather.js';

const emitter = 'compiler/target/wasm32-unknown-unknown/release/examples/gather_store.wasm';
const worker = 'emulatorjs-build/guest/region-analysis/dolphin_libretro.wasm';
const standalone = 'libretro-build/browser-probe-region-analysis/dolphin-core-upstream.wasm';
const adapter = 'test/rust-regions/gather.js';
export const gatherInputs = [emitter,worker,adapter,'test/rust-regions/gather-store.mjs',
  'test/rust-regions/gather-evidence.mjs','test/rust-regions/gather-study.mjs'];
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

function audited(link,source) {
  const [path,hash] = link === 1 ?
    [worker,'a66e34b260ad5d91162cb482254420b2c207e6fef5a340c16dd455ebdef1892f'] :
    [standalone,'090611b4842da85609a4704288e4c58af49ed50e6f04b05fc39e76d60499056b'];
  if (digest(readFileSync(path)) !== hash ||
      digest(source) !== 'd94db9653c81c2dff73d5fa715118c21a5c5f0c00a39c2b1ade0095db8a5e340')
    throw Error('Unaudited gather link or assembler');
  return gatherModule(source);
}

// Append local bodies with the existing write imports' types. Original
// indexes, table membership, hints, dispatch and entry records survive.
// Only fixed-width call immediates are redirected. The assembler computes
// new absolute heap relocation offsets after emitting both sections.
export function gatherModule(source) {
  function patch(anchor,value) {
    const parts = source.split(anchor);
    if (parts.length !== 2) throw Error('Unexpected gather assembler');
    source = parts.join(value);
  }
  patch('const LOCAL_FUNCTIONS = 3 + fragments.length;',`
  if (!sharedMemory || memoryPages !== 24576 || !gather) throw Error('Missing gather binding');
  const stores = gather.prepare(helperNames,helpers,FIRST + fragments.length);
  const nStores = stores.privateBodies.length;
  const LOCAL_FUNCTIONS = 3 + fragments.length + nStores;
  const countGrowth = ulebLength(LOCAL_FUNCTIONS)-ulebLength(LOCAL_FUNCTIONS-nStores);`);
  patch('if (r.kind === "import") index = helperIndex.get(r.name);',
    'if (r.kind === "import") index = stores.resolve(helperIndex.get(r.name));');
  patch('for (let i = 0; i < LOCAL_FUNCTIONS; i++) uleb(funcs, TYPE_STATE);',`
  for (let i = 0; i < LOCAL_FUNCTIONS-nStores; i++) uleb(funcs, TYPE_STATE);
  const originalTypes = funcs.length-countGrowth;
  for (const {index} of stores.privateBodies) uleb(funcs,helperType[index]);`);
  const bodies = 'for (const b of bodies) { uleb(code, b.length); bodyAt.push(code.length); append(b); }';
  patch(bodies,bodies+`
  const originalCode = code.length-countGrowth;
  for (const {code:b} of stores.privateBodies) { uleb(code,b.length); append(b); }`);
  const result = 'return {\n    bytes: Uint8Array.from(out),';
  patch(result,`const payload = n => n + ulebLength(n);
  stores.record(out.length, payload(funcs.length)-payload(originalTypes)+payload(code.length)-payload(originalCode));
  `+result);
  return 'let gather; export function bindStores(s) { if (gather) throw Error("Duplicate gather binding"); gather=s; }\n'+source;
}

async function linkedAssembler(core,mode,link) {
  const path = (process.env.DOLPHIN_SOURCE ?? 'vendor/wasm-dolphin')+'/src/aot-region-module.js';
  const source = audited(link,readFileSync(path,'utf8'));
  const study = bindGather(core,mode,new WebAssembly.Module(readFileSync(emitter)),link);
  const {bindStores,assembleRegion} = await import('data:text/javascript;base64,'+
    Buffer.from(source).toString('base64')+'#'+crypto.randomUUID());
  bindStores(study);
  return {assembleRegion,snapshot:study.snapshot,report:study.report};
}

export function gatherAssembler(core,mode) {
  return linkedAssembler(core,mode,2);
}

// Offline code inspection only. Never return the browser linker to a
// standalone caller or instantiate the generated module on this link.
export async function browserGatherImage(core,assembleBytes,fragments) {
  const {assembleRegion,report} = await linkedAssembler(core,'timing',1);
  const bytes = assembleBytes(fragments,assembleRegion);
  return {bytes,receipt:await report()};
}

export function gatherRoutes(routes,previous,mode) {
  if (!['probe','hits','control','timing'].includes(mode)) throw Error('Unexpected gather mode');
  const assembler = '/player/devices/aot-region-module.js';
  const source = audited(1,readFileSync(routes.get(assembler),'utf8'));
  routes.set('/player/gather.wasm',emitter);
  routes.set('/player/gather.js',adapter);
  const setup = `import {bindGather} from '/player/gather.js';
import {bindStores} from './aot-region-module.js';
const emitter = await WebAssembly.compileStreaming(fetch('/player/gather.wasm'));
const stores = bindGather(window.EJS_emulator.Module,'${mode}',emitter,1);
bindStores(stores);
window.gatherStudy = stores;
`;
  return (path,bytes) => {
    if (path === assembler) return source;
    const body = previous(path,bytes);
    return path === '/player/devices/aot-optimizer.js' ? setup+body : body;
  };
}
