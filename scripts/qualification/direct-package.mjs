// SPDX-License-Identifier: GPL-2.0-or-later
// Receipt and adapter for the lab-only translation trailer. Never infer a
// compiler selection from a query string, a game ID or a session message.
import {digest,readAsset} from '../player-package.mjs';

export const directBuild = 'emulatorjs-build/direct/';
const common = [
  ['direct.js','scripts/qualification/direct.js'],
  ['direct-session.js','scripts/qualification/direct-session.js'],
  ['emit.js','test/gpr-traffic/emit.js'],
  ...['placement-proof','source-snapshot','expressions','expression-paths','expression-packets']
    .map(name => [name+'.js','test/rust-regions/'+name+'.js'])
];

// The selected module, static JS binding and build target are indivisible.
// Use fresh maps so a caller cannot alter the allowlist used at publication.
export function directArtifact(abi) {
  const release = 'compiler/target/wasm32-unknown-unknown/release/';
  switch (abi) {
    case 'paired_v1': return {
      file:'paired-worker.wasm',build:['-p','paired-worker'],
      imports:[['census','read'],['census','sites'],['guard','read'],['guard','publish']],
      exports:['paired_body_v1','paired_slot_v1'],
      files:new Map([...common,
        ['paired-worker.wasm',release+'paired_worker.wasm'],
        ['backend.js','scripts/qualification/paired-adapter.js'],
        ['paired-body.js','test/rust-regions/paired-body.js']])
    };
    case 'register_save_v1': return {
      file:'register-save.wasm',build:['-p','wasm-emitter','--example','register_save'],
      imports:[['region','read'],['region','publish']],
      exports:['register_save_slot_v1','register_save_v1'],
      files:new Map([...common,
        ['register-save.wasm',release+'examples/register_save.wasm'],
        ['backend.js','scripts/qualification/save-adapter.js'],
        ['register-save.js','test/rust-regions/register-save.js']])
    };
    default: throw Error('Unknown direct compiler ABI');
  }
}

export const directFiles = directArtifact('paired_v1').files;

export function directReceipt() {
  const {trailer,files} = JSON.parse(readAsset(directBuild+'link.json'));
  const expected = ['dolphin_libretro.js','dolphin_libretro.wasm','dolphin_libretro.js.symbols',
    'CachedInterpreter.cpp'];
  if (trailer !== 'LAB1' || Object.keys(files).length !== expected.length ||
      expected.some(name => digest(readAsset(directBuild+name)) !== files[name]) ||
      files['dolphin_libretro.wasm'] === digest(readAsset('emulatorjs-build/dolphin_libretro.wasm')))
    throw Error('Expected a dedicated direct lab core');
  return files;
}

function replace(source,anchor,replacement) {
  if (source.split(anchor).length !== 2) throw Error('Unexpected direct hook');
  return source.replace(anchor,replacement);
}

export function directHooks(optimizer,translator) {
  const prefix = "import {session as direct} from '../direct/direct-session.js';\n";
  const accepted = 'if (r.fragment) fragments.push(r.fragment, ...(r.continuations ?? []));';
  const invoke = 'await this.assemble(fragments)';
  const result = '  return { entry: f.entry, fragment: { entry, entries, code: m.HEAPU8.slice(at, at + codeLength), relocs, layout, ...(heapBases ? { heapBases } : {}) } };';
  const original = replace(optimizer,accepted,'if (r.fragment) direct.remember(batch[n],r);\n        '+accepted);
  const lower = replace(original,invoke,'await this.assemble(direct.lower(fragments))');
  const capture = replace(translator,result,result.replace('return ','const result = ')+
    '\n  direct.capture(m,f,result.fragment,at+4*Math.ceil(codeLength/4));\n  return result;');
  return [prefix+lower,prefix+capture];
}

export function directAssets(assets,gpu,files,abi = 'paired_v1') {
  const spec = directArtifact(abi);
  if (files.size !== spec.files.size || [...spec.files].some(([name,path]) =>
    !files.has(name) || (name !== spec.file && !readAsset(path).equals(files.get(name)))))
    throw Error('Unexpected direct assets');
  const bytes = files.get(spec.file), module = new WebAssembly.Module(bytes);
  const imports = WebAssembly.Module.imports(module);
  const exports = WebAssembly.Module.exports(module);
  const expected = [['memory','memory'],['global','__data_end'],['global','__heap_base'],
    ...spec.exports.map(name => ['function',name])];
  if (imports.length !== spec.imports.length || spec.imports.some(([source,name]) =>
    !imports.some(e => e.kind === 'function' && e.module === source && e.name === name)) ||
    exports.length !== expected.length || expected.some(([kind,name]) =>
      !exports.some(e => e.kind === kind && e.name === name)))
    throw Error('Unexpected direct compiler ABI');
  if (!readAsset(spec.files.get(spec.file)).equals(bytes)) throw Error('Direct compiler changed before publication');
  const optimizer = gpu+'devices/aot-optimizer.js', translator = gpu+'devices/aot-orchestrator.js';
  const [source,grow] = directHooks(assets.get(optimizer).toString(),assets.get(translator).toString());
  const shared = new Map(assets);
  for (const [name,data] of files) shared.set(gpu+'direct/'+name,data);
  shared.set(optimizer,Buffer.from(source));
  shared.set(translator,Buffer.from(grow));
  const sha256 = digest(bytes);
  const planner = gpu+'regions.js', hook = '    let done;\n    optimizer.addEventListener(';
  function plan(apply) {
    const activate = "    await startDirect(core, {...keyParts, layout}, signal, '"+sha256+"', "+apply+");\n";
    return Buffer.from("import {startDirect} from './direct/direct-session.js';\n"+
      replace(assets.get(planner).toString(),hook,activate+hook));
  }
  shared.set(planner,plan(false));
  return {shared,candidate:plan(true),direct:{abi,trailer:'LAB1',file:gpu+'direct/'+spec.file,sha256}};
}
