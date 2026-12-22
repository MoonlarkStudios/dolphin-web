// SPDX-License-Identifier: GPL-2.0-or-later
// The helper contains absolute memory operands. Fail closed on a relink,
// even if the compiler version, source layout and function size still match.
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {bindChain} from './chain-exit.js';

const emitter = 'compiler/target/wasm32-unknown-unknown/release/examples/chain_stub.wasm';
const worker = {
  path:'emulatorjs-build/guest/region-analysis/dolphin_libretro.wasm',
  library:'a66e34b260ad5d91162cb482254420b2c207e6fef5a340c16dd455ebdef1892f',
  helper:'31e6db4f1026ab9cdb26fc5d73382ee4777425ddddb1e3ea0a61512a5f786df3',
  offset:3770954, slot:3596
};
const standalone = {
  path:'libretro-build/browser-probe-region-analysis/dolphin-core-upstream.wasm',
  library:'090611b4842da85609a4704288e4c58af49ed50e6f04b05fc39e76d60499056b',
  helper:'546093cc2a1ae929078d917e494a427c106c8383e7ad3c6a81620b2b7083a235',
  offset:3213752, slot:345
};
export const chainInputs = [emitter, worker.path, 'test/rust-regions/chain-exit.js'];
const hash = b => createHash('sha256').update(b).digest('hex');

export function checkChainArchive(data) {
  if (!Buffer.isBuffer(data) || hash(data) !== '2d8b85348d0c62e6def18dab0ae888b16b38668a5618b3d9f22a8faffee54d2c')
    throw Error('Unaudited chain archive');
}

function audited({path, library, helper, slot, offset}) {
  const bytes = readFileSync(path);
  const body = bytes.subarray(offset, offset + 1488);
  if (hash(bytes) !== library || hash(body) !== helper)
    throw Error('Unaudited chain helper or linked library');
  return {body:Array.from(body), library, helper, slot};
}

// Keep the dispatch miss at STUB. The two external transfer functions
// follow every owned and private body. Neither gets an entry or table slot.
function splitChannels(source, patch) {
  const list = source.includes('const LOCAL_FUNCTIONS = 3 + allBodies.length;') ? 'allBodies' : 'fragments';
  const indices = 'const CHAIN = helperNames.length, DISPATCHER = CHAIN + (chain ? 1 : 0), ' +
    'INNER = DISPATCHER + 1, STUB = INNER + 1, FIRST = STUB + 1;';
  for (const anchor of [
    'const bodies = '+list+'.map((f, fi) => {',
    'else if (r.kind === "dispatch") index = INNER;',
    'for (const missing of [1, chain ? { stub: STUB } : 0]) {',
    'out.push(OP.localGet, 0, OP.returnCall); uleb(out, missing.stub);',
    'for (let i = 0; i < fragments.length; i++) uleb(elem, FIRST + i);',
    'uleb(funcs, LOCAL_FUNCTIONS);\n  for (let i = 0; i < LOCAL_FUNCTIONS; i++) uleb(funcs, TYPE_STATE);',
    'uleb(code, LOCAL_FUNCTIONS);'
  ]) if (source.split(anchor).length !== 2) throw Error('Unexpected chain assembler');
  patch(indices+'\n  const LOCAL_FUNCTIONS = 3 + '+list+'.length;',indices+`
  const JUMP_STUB = FIRST + ${list}.length, CALL_STUB = JUMP_STUB + 1;
  const LOCAL_FUNCTIONS = 5 + ${list}.length;`);
  for (const kind of ['jump','call']) {
    const resolve = 'else if (r.kind === "'+kind+'") index = entryOwner.get(r.targetPc >>> 0) ?? ';
    patch(resolve+'STUB;',resolve+kind.toUpperCase()+'_STUB;');
  }
  const bodies = 'for (const b of bodies) { uleb(code, b.length); bodyAt.push(code.length); append(b); }';
  // Count field widths in both sections can grow at 128 functions.
  // Each new function has one type byte and a length-prefixed body.
  patch(bodies,bodies+`
  if (FIRST + bodies.length !== JUMP_STUB) throw Error('Unexpected chain body count');
  const width = ulebLength(LOCAL_FUNCTIONS) - ulebLength(LOCAL_FUNCTIONS - 2);
  const funcGrowth = 2 + width;
  let codeGrowth = extra + width;
  for (const kind of ['jump','call']) {
    const body = study.emit(stub, CHAIN, kind);
    uleb(code, body.length); append(body);
    codeGrowth += ulebLength(body.length) + body.length;
  }
  const growth = (size, delta) => delta + ulebLength(size) - ulebLength(size - delta);`);
}

// Change the stub before serializing the code section, so the original
// assembler calculates all body offsets, branch hints and heap relocations.
export function chainAssembler(source, {channels = false} = {}) {
  function patch(anchor, value) {
    const parts = source.split(anchor);
    if (parts.length !== 2) throw Error('Unexpected chain assembler');
    source = parts.join(value);
  }
  if (typeof channels !== 'boolean') throw Error('Invalid chain channels');
  if (channels) splitChannels(source, patch);
  patch('uleb(code, stub.length); append(stub);', `if (!chain || !sharedMemory || TYPE_STATE !== 0 || memoryPages !== 24576)
    throw Error('Expected chained shared-memory region');
  const emitted = study.emit(stub, CHAIN${channels ? ", 'dispatch'" : ''});
  const extra = emitted.length + ulebLength(emitted.length) - stub.length - ulebLength(stub.length);
  uleb(code, emitted.length); append(emitted);`);
  const result = 'return {\n    bytes: Uint8Array.from(out),';
  const growth = channels ? 'growth(funcs.length, funcGrowth) + growth(code.length, codeGrowth)' :
    'extra + ulebLength(code.length) - ulebLength(code.length - extra)';
  patch(result, `study.record(emitted, out.length, ${growth});
  ` + result);
  return 'let study; export function bindStudy(s) { study = s; }\n' + source;
}

export async function stubAssembler(core, mode, adapt = source => source) {
  const compiler = new WebAssembly.Module(readFileSync(emitter));
  const study = await bindChain(core, mode, compiler, audited(standalone));
  const path = (process.env.DOLPHIN_SOURCE || 'vendor/wasm-dolphin') + '/src/aot-region-module.js';
  const source = chainAssembler(adapt(readFileSync(path, 'utf8')));
  const {bindStudy, assembleRegion} = await import('data:text/javascript;base64,' +
    Buffer.from(source).toString('base64') + '#' + crypto.randomUUID());
  bindStudy(study);
  return {assembleRegion, snapshot:study.snapshot};
}

export function validCallChain(pass, mode, exit) {
  if (pass === 'callOriginal') return mode === 'control' && exit === 'control';
  if (pass === 'callMaterialized') return mode === 'control' && ['control','timing'].includes(exit);
  return pass === 'callLive' && ['hits','timing'].includes(mode) && (exit === 'control' || exit === mode);
}

export function chainRoutes(routes, mode, previous) {
  if (!['control','timing','hits'].includes(mode)) throw Error('Invalid chain mode');
  const assembler = '/player/devices/aot-region-module.js';
  const optimizer = '/player/devices/aot-optimizer.js';
  routes.set('/player/chain.wasm', emitter);
  routes.set('/player/chain-exit.js', 'test/rust-regions/chain-exit.js');
  const source = readFileSync(routes.get(assembler), 'utf8');
  const adapted = chainAssembler(previous ? previous(assembler, source) : source);
  const setup = `import {bindChain} from '/player/chain-exit.js';
import {bindStudy} from './aot-region-module.js';
const compiler = await WebAssembly.compileStreaming(fetch('/player/chain.wasm'));
const study = await bindChain(window.EJS_emulator.Module, '${mode}', compiler, ${JSON.stringify(audited(worker))});
bindStudy(study);
window.chainStudy = study;
${previous ? '' : 'window.rustHits = study.snapshot;'}
`;
  return (path, bytes) => {
    if (path === assembler) return adapted;
    const body = previous ? previous(path, bytes) : bytes;
    return path === optimizer ? setup + body : body;
  };
}
