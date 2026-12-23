// SPDX-License-Identifier: GPL-2.0-or-later
// Only the benchmark server can replace this module. The planner uses
// original lengths and entry ownership. Assembly sees rewritten code,
// updated relocation sites and the original layout and heap identities.
import {readFileSync} from 'node:fs';
import {candidates, isPipeline} from './pipeline.js';
import {researchCounters} from './lower.js';
import {censusPasses} from './census.js';
import {machineRoutes, machineSetup} from './machine-capture.js';
import {observeBranches} from './branch-check.js';
import {privateAssembler} from './private-assembler.mjs';
import {placementRoutes} from './placement-routes.mjs';
import {chainRoutes} from './chain-stub.mjs';
import {gatherRoutes} from './gather-store.mjs';
import {dispatchRoutes} from './dispatch-routes.mjs';
import {dualArm} from './dual-dispatch.mjs';
import {registerRoutes} from './register-routes.mjs';
import {loadRoutes} from './load-routes.mjs';
import {cumulativeLoadRoutes} from './cumulative-load-routes.mjs';
import {endianRoutes} from './endian-routes.mjs';
import {scalarRoutes} from './scalar-routes.mjs';
import {returnRoutes} from './return-routes.mjs';
import {publicPairRoutes} from './public-pair-routes.mjs';

export const workerPath = 'compiler/target/wasm32-unknown-unknown/release/region_worker.wasm';
export const researchWorkerPath = 'compiler/target/research/wasm32-unknown-unknown/release/region_worker.wasm';

// Pin the audited cumulative artifact even if adding a diagnostic scanner
// changes the current workspace's region worker binary.
export const directWorkerPath = process.env.DOLPHIN_PLACEMENT_WORKER ?? workerPath;
export const censusPath = 'compiler/target/wasm32-unknown-unknown/release/examples/region_census.wasm';
export const sourcePath = 'compiler/target/wasm32-unknown-unknown/release/examples/source_profile.wasm';
export const analysisPath = 'compiler/target/wasm32-unknown-unknown/release/examples/analysis_worker.wasm';
export const pairedPath = 'compiler/target/wasm32-unknown-unknown/release/examples/paired_guard.wasm';
export const callPath = 'compiler/target/wasm32-unknown-unknown/release/examples/call_region.wasm';
export const branchPasses = ['branchOriginal','branchSolo','branchJoint'];
export const leafPasses = ['leafOriginal','leafJoint','leafInline'];
export const parentPasses = ['parentOriginal','parentJoint','parentTriple','parentLive','parentInline','parentFrame'];
export const parentMachines = ['parentTriple','parentInline','parentLive','parentFrame'];
export const pairedCallPasses = ['pairOriginal','pairDirect','pairInline','pairCarry'];
export const callPasses = [...branchPasses,...leafPasses,...parentPasses,'callOriginal','callMaterialized','callLive','callReuse','callJoint','callSolo','callThrough'];
export const savePath = 'compiler/target/wasm32-unknown-unknown/release/examples/register_save.wasm';
export const restorePath = 'compiler/target/wasm32-unknown-unknown/release/examples/register_restore.wasm';
export const wordReturnPath = 'compiler/target/wasm32-unknown-unknown/release/examples/word_return.wasm';

function blockRoutes(routes, path, parts, mode, pass, placement) {
  const study = process.env.BENCH_FALLBACK_STUDY === '1';
  const layout = pass === 'pairedBridge' || pass === 'pairedMerged';
  const pair = pairedCallPasses.includes(pass);
  if (pair) {
    routes.set('/player/paired-call.js', 'test/rust-regions/paired-call.js');
    routes.set('/player/paired-body.js', 'test/rust-regions/paired-body.js');
  }
  const call = pair || callPasses.includes(pass);
  const branches = branchPasses.includes(pass);
  const parent = parentPasses.includes(pass);
  const insertion = pass === 'parentInline' || pass === 'parentFrame';
  if (parent && !(mode === 'machine' && parentMachines.includes(pass)) &&
      (insertion || pass === 'parentLive' ?
      !['hits','timing'].includes(mode) : mode !== 'control')) throw Error('Expected a parent arm');
  if (parent) routes.set('/player/parent-region.js', 'test/rust-regions/parent-region.js');
  const leaf = leafPasses.includes(pass);
  if (leaf && (pass === 'leafInline' ? !['hits','timing'].includes(mode) : mode !== 'control'))
    throw Error('Expected a guarded leaf arm');
  if (leaf) routes.set('/player/leaf-region.js', 'test/rust-regions/leaf-region.js');
  if (['callSolo','callThrough',...branchPasses].includes(pass) && mode !== 'control')
    throw Error('Expected placement control');
  const joint = pass === 'callJoint' || (pass === 'parentTriple' && mode === 'machine');
  if (joint && mode !== 'machine') throw Error('Expected grouped machine profile');
  if (call) {
    // In a fixed-group study the planner must run before the direct
    // compiler verifies joint ownership of every selected source.
    const anchor = placement ? 'globalThis.placementStudy.group(m,groups);' :
      'groups.push(...groupRegions(m, order, { maxFunctions: this.maxFunctions }));';
    if (parts[0].split(anchor).length !== 2) throw Error('Unrecognized grouping hook');
    parts[0] = parts[0].replace(anchor, anchor + '\n      blocks.group(m, groups);');
    for (const name of ['call-region','call-groups','branch-check'])
      routes.set('/player/' + name + '.js', 'test/rust-regions/' + name + '.js');
  }
  const save = pass === 'registerSave' && mode !== 'control';
  const restore = pass === 'registerRestore' && mode !== 'control';
  const words = pass === 'wordReturn' && mode !== 'control';
  const split = (call && !pair && !leaf && !insertion && !joint && mode !== 'control') || words || pass === 'pairedBridge' || (pass === 'pairedSplit' && mode !== 'control');
  const paired = layout || (['pairedSplit', 'pairedBody'].includes(pass) && (study || mode !== 'control'));
  const diagnostic = mode === 'machine';
  const selection = pass === 'selection' || pass === 'sourceSelection' || pass === 'blockSource';
  const translator = '/player/devices/aot-orchestrator.js';
  const original = placement?.translator ?? readFileSync(routes.get(translator), 'utf8');
  const result = '  return { entry: f.entry, fragment: { entry, entries, code: m.HEAPU8.slice(at, at + codeLength), relocs, layout, ...(heapBases ? { heapBases } : {}) } };';
  const accepted = 'if (r.fragment) fragments.push(r.fragment, ...(r.continuations ?? []));';
  if (original.split(result).length !== 2 || parts[0].split(accepted).length !== 2)
    throw Error('Unrecognized block translation hooks');
  const observe = result.replace('return ', 'const result = ') +
    '\n  globalThis.rustBlocks.capture(m, f, result);' +
    (diagnostic ? '\n  globalThis.machineTranslation(m, f, result.fragment);' : '') +
    '\n  return result;';
  const translate = original.replace(result, observe);
  for (const name of ['expressions', 'expression-packets', 'expression-paths', 'source-snapshot', 'live-blocks'])
    routes.set('/player/' + name + '.js', 'test/rust-regions/' + name + '.js');
  let modules = '';
  if (layout) routes.set('/player/fallback-layout.js', 'test/rust-regions/fallback-layout.js');
  if (save || restore) {
    const adapter = restore ? 'register-restore' : 'register-save';
    routes.set(`/player/${adapter}.js`, `test/rust-regions/${adapter}.js`);
    routes.set('/player/analysis.wasm', restore ? restorePath : savePath);
    modules = "analysis:await WebAssembly.compileStreaming(fetch('/player/analysis.wasm')),";
  } else if (mode !== 'control' || study || call) {
    routes.set('/player/census.wasm', censusPath);
    routes.set('/player/analysis.wasm', pair ? pairedPath : call ? callPath : words ? wordReturnPath : paired ? pairedPath : analysisPath);
    if (words || call) routes.set('/player/word-return.js', 'test/rust-regions/word-return.js');
    if (paired) routes.set('/player/paired-body.js', 'test/rust-regions/paired-body.js');
    modules = `census:await WebAssembly.compileStreaming(fetch('/player/census.wasm')),
  analysis:await WebAssembly.compileStreaming(fetch('/player/analysis.wasm')),`;
  }
  if (mode === 'hits') routes.set('/player/marker.js', 'test/gpr-traffic/emit.js');
  if (selection && mode === 'hits') counterModules(routes);
  const setup = `import {blockPass} from '/player/live-blocks.js';
${placement ? "import {placedSnapshot} from '/player/placement-proof.js';" : ''}
${layout ? "import * as layout from '/player/fallback-layout.js';" : ''}
${pair ? "import {pairedCallCompiler as callCompiler} from '/player/paired-call.js';" :
  parent ? "import {parentCompiler as callCompiler} from '/player/parent-region.js';" :
  leaf ? "import {leafCompiler as callCompiler} from '/player/leaf-region.js';" :
  call ? "import {callCompiler} from '/player/call-groups.js';" : ''}
${save ? "import {registerSaveCompiler} from '/player/register-save.js';" : ''}
${restore ? "import {registerRestoreCompiler} from '/player/register-restore.js';" : ''}
${words ? "import {wordReturnCompiler} from '/player/word-return.js';" : ''}
${paired ? "import {pairedCompiler} from '/player/paired-body.js';" : ''}
import {coreAotKeyParts, coreHeapBases} from './aot-orchestrator.js';
import {regionHash} from './aot-plan.js';
${mode === 'hits' ? "import {instrumentSites} from '/player/marker.js';" : ''}
${selection && mode === 'hits' ? "import {createCensus} from '/player/census.js';" : ''}
${process.env.BENCH_PARENT_EXITS === '1' ? "import {parentExitSites} from '/player/parent-region.js';" : ''}
const blocks = blockPass(window.EJS_emulator.Module, {coreAotKeyParts, coreHeapBases, regionHash}, {
  study:${study}, ${layout ? 'layout,' : ''}
  ${paired ? 'pairedCompiler,' : ''}
  ${call ? 'callCompiler,' : ''}
  ${placement ? 'placed:true, placedSnapshot,' : ''}
  ${process.env.BENCH_PARENT_EXITS === '1' ? 'parentExitSites,' : ''}
  ${save ? 'registerSaveCompiler,' : ''}
  ${restore ? 'registerRestoreCompiler,' : ''}
  ${words ? 'wordReturnCompiler,' : ''}
  ${selection && mode === 'hits' ? 'createCensus,' : ''}
  mode:'${joint ? 'control' : diagnostic ? 'timing' : mode}', pass:'${pass}',
  ${modules} ${mode === 'hits' ? 'insert:instrumentSites' : ''}
});
globalThis.rustBlocks = blocks;
window.rustHits = blocks.hits;
`;
  const capture = diagnostic ? machineSetup(routes) + `
async function captureDirect(original, chain, assemble) {
  const edited = blocks.rewrite(original, chain);
  return machine.assembled(edited, chain, await assemble(edited), original,
    ${words || (call && !insertion)}, ${pass === 'pairedBridge'});
}
` : '';
  const remember = 'if (r.fragment) blocks.remember(batch[n], r);\n        ' +
    (diagnostic ? 'if (r.fragment) machine.remember(batch[n], r);\n        ' : '');
  const assembly = diagnostic ? 'await captureDirect(fragments, this.chain, group => this.assemble(group))' :
    placement?.batch ? 'await this.assemble(blocks.rewrite(fragments, this.chain, globalThis.placementStudy.lower(fragments)))' :
    call ? 'await this.assemble(blocks.rewrite(fragments, this.chain))' :
    'await this.assemble(blocks.rewrite(fragments))';
  const optimizer = setup + capture + parts[0].replace(accepted, remember + accepted) + assembly + parts[1];
  const assembler = '/player/devices/aot-region-module.js';
  const adapted = branches ? observeBranches(readFileSync(routes.get(assembler),'utf8')) :
    split && privateAssembler(readFileSync(routes.get(assembler), 'utf8'));
  return (route, body) => route === path ? optimizer : route === translator ? translate :
    (branches || split) && route === assembler ? adapted : body;
}

function sourceRoutes(routes, path, parts) {
  routes.set('/player/source-profile.wasm', sourcePath);
  routes.set('/player/source-snapshot.js', 'test/rust-regions/source-snapshot.js');
  routes.set('/player/source-coverage.js', 'test/rust-regions/source-coverage.js');
  const hook = `import {sourceCoverage} from '/player/source-coverage.js';
import {coreAotKeyParts, coreHeapBases} from './aot-orchestrator.js';
import {regionHash} from './aot-plan.js';
const sourceModule = await WebAssembly.compileStreaming(fetch('/player/source-profile.wasm'));
const sources = sourceCoverage(window.EJS_emulator.Module, {coreAotKeyParts, coreHeapBases, regionHash}, sourceModule);
window.rustCoverage = sources.snapshot;
window.rustSourceReport = sources.report;
`;
  const remember = 'if (r.fragment) fragments.push(r.fragment, ...(r.continuations ?? []));';
  const before = parts[0].split(remember);
  if (before.length !== 2) throw Error('Unknown primary translation hook');
  const record = 'if (r.fragment) sources.remember(batch[n], r);\n        ';
  const source = hook + before.join(record + remember) + 'await this.assemble(sources.inspect(fragments))' + parts[1];
  return (route, body) => route === path ? source : body;
}

function counterModules(routes) {
  routes.set('/player/census.js', 'test/rust-regions/census.js');
  routes.set('/player/selection.js', 'test/rust-regions/selection.js');
  routes.set('/player/expression-paths.js', 'test/rust-regions/expression-paths.js');
  routes.set('/player/call-sites.js', 'test/rust-regions/call-sites.js');
  routes.set('/player/carry-sites.js', 'test/rust-regions/carry-sites.js');
}

function censusRoutes(routes, path, parts, pass) {
  routes.set('/player/census.wasm', censusPath);
  counterModules(routes);
  routes.set('/player/marker.js', 'test/gpr-traffic/emit.js');
  const hook = `import {createCensus} from '/player/census.js';
import {instrumentFragment} from '/player/marker.js';
const censusModule = await WebAssembly.compileStreaming(fetch('/player/census.wasm'));
const counters = createCensus(window.EJS_emulator.Module, censusModule, instrumentFragment, '${pass}');
window.rustReport = counters.report;
window.rustHits = counters.snapshot;
`;
  const source = hook + parts.join('await this.assemble(counters.instrumentGroup(fragments))');
  return (route, body) => route === path ? source : body;
}

export function rustRoutes(routes, mode, pass) {
  if (mode === 'placementScalar') return scalarRoutes(routes,directWorkerPath,pass);
  if (mode === 'placementEndian') return endianRoutes(routes,directWorkerPath,researchWorkerPath,pass);
  if (mode === 'placementLanes') return endianRoutes(routes,directWorkerPath,researchWorkerPath,pass,'lanes');
  if (mode === 'placementBias') return endianRoutes(routes,directWorkerPath,researchWorkerPath,pass,'bias');
  if (mode === 'placementCumulativeLoad')
    return cumulativeLoadRoutes(routes,directWorkerPath,analysisPath,censusPath,pass);
  if (mode === 'placementProbe') {
    if (pass === 'returns') return returnRoutes(routes,directWorkerPath,censusPath,'probe');
    if (pass !== 'loads') throw Error('Unknown placement probe');
    return loadRoutes(routes,directWorkerPath,analysisPath,censusPath);
  }
  if (mode === 'placementReturn') {
    if (pass === 'probe') throw Error('Marked returns require a probe');
    return returnRoutes(routes,directWorkerPath,censusPath,pass);
  }
  if (mode === 'placementLoad') {
    if (pass === undefined || pass === 'probe') throw Error('Expected an unmarked load group arm');
    return loadRoutes(routes,directWorkerPath,analysisPath,censusPath,pass);
  }
  if (mode === 'placementRun') return registerRoutes(routes,directWorkerPath,pass);
  if (mode === 'placementGather') {
    if (typeof pass?.batch !== 'boolean') throw Error('Invalid gather placement');
    if (pass.pair !== undefined) {
      if (pass.exit?.arm !== undefined) {
        const arm = dualArm(pass.exit.arm);
        if (!pass.batch || pass.mode !== 'timing' || pass.pair !== arm.pair ||
            pass.exit.mode !== arm.mode || pass.exit.selection !== arm.selection)
          throw Error('Invalid dual dispatch placement');
        const adapter = gatherRoutes(routes,publicPairRoutes(routes,directWorkerPath,arm.pair),'timing');
        return dispatchRoutes(routes,adapter,pass.exit);
      }
      if (!pass.batch || pass.exit !== undefined || !['timing','control'].includes(pass.mode))
        throw Error('Invalid public pair placement');
      return gatherRoutes(routes,publicPairRoutes(routes,directWorkerPath,pass.pair),pass.mode);
    }
    const adapter = gatherRoutes(routes,placementRoutes(routes,pass.batch,undefined,directWorkerPath),pass.mode);
    return pass.exit ? dispatchRoutes(routes,adapter,pass.exit) : adapter;
  }
  if (mode === 'placementDirect') {
    const {batch,mode:kind,pass:name} = pass ?? {};
    const pair = pairedCallPasses.includes(name);
    if (typeof batch !== 'boolean' || !['control','hits','timing'].includes(kind) ||
        (pair ? !batch || (name === 'pairOriginal') !== (kind === 'control') : !['registerSave','registerRestore'].includes(name)))
      throw Error('Invalid placed direct compilation');
    return placementRoutes(routes,batch,(path,parts,placement) =>
      blockRoutes(routes,path,parts,kind,name,placement),directWorkerPath);
  }
  if (mode === 'placementCall') {
    const {batch,mode:kind,pass:name} = pass ?? {};
    const control = ['parentTriple','leafJoint'].includes(name);
    if (typeof batch !== 'boolean' || (control ? kind !== 'control' :
        !['parentInline','leafInline'].includes(name) || !['timing','hits'].includes(kind)))
      throw Error('Invalid placed call');
    return placementRoutes(routes,batch,(path,parts,placement) =>
      blockRoutes(routes,path,parts,kind,name,placement));
  }
  if (['placement','placementMachine','placementTransfer'].includes(mode)) {
    if (pass !== undefined && pass !== 'batch') throw Error('Invalid placement pass');
    const diagnostic = mode === 'placement' ? undefined : (path,parts,placement) =>
      machineRoutes(routes,path,parts,mode === 'placementMachine' ? 'machine' : 'transfer',placement);
    return placementRoutes(routes,pass === 'batch',diagnostic);
  }
  if (pass === 'chainStub') return chainRoutes(routes, mode);
  const capture = ['machine', 'paired', 'multi', 'transfer'].includes(mode);
  const coverage = mode === 'coverage' || mode === 'source' || capture;
  const tiers = mode === 'tiers';
  if (tiers && pass !== undefined) throw Error('Tier attribution requires original fragments');
  const directProfile = mode === 'machine' && ['pairedBody', 'pairedSplit', 'pairedMerged', 'pairedBridge', 'wordReturn', ...callPasses].includes(pass);
  if (coverage && pass !== undefined && !directProfile) throw Error('Coverage keeps the original fragment');
  if (pass === undefined) pass = 'registers';
  const census = censusPasses.includes(pass);
  const blocks = ['blocks', 'blockBatch', 'blockSource', 'blockPaths', 'pairedBody', 'pairedSplit', 'pairedMerged', 'pairedBridge', 'wordReturn',
    ...callPasses, 'selection', 'sourceSelection'].includes(pass);
  if (census ? mode !== 'hits' && !(blocks && mode === 'control') : !blocks && !candidates.includes(pass))
    throw Error('Invalid Rust region pass');
  if (!coverage && !tiers && !['timing','hits'].includes(mode) && !(blocks && mode === 'control'))
    throw Error('Invalid Rust region mode');
  const path = '/player/devices/aot-optimizer.js';
  const parts = readFileSync(routes.get(path), 'utf8').split('await this.assemble(fragments)');
  if (parts.length !== 2) throw Error('Unknown optimizer assembly hook');
  if (blocks) return blockRoutes(routes, path, parts, mode, pass);
  if (capture) return machineRoutes(routes, path, parts, mode);
  if (census) return censusRoutes(routes, path, parts, pass);
  routes.set('/player/lower.js', 'test/rust-regions/lower.js');
  routes.set('/player/swap.js', 'test/rust-regions/swap.js');
  routes.set('/player/relocations.js', 'test/rust-regions/relocations.js');
  if (tiers || coverage) routes.set('/player/coverage.js', 'test/rust-regions/coverage.js');
  if (mode === 'source') return sourceRoutes(routes, path, parts);
  if (tiers) {
    const hook = `import {tierGroup} from '/player/coverage.js';
const groups = [];
window.rustTierGroups = () => groups;
function inspect(fragments) {
  groups.push(tierGroup(fragments));
  return fragments;
}
`;
    const source = hook + parts.join('await this.assemble(inspect(fragments))');
    return (route, body) => route === path ? source : body;
  }
  const research = Object.hasOwn(researchCounters, pass);
  routes.set('/player/region-worker.wasm', research ? researchWorkerPath : workerPath);
  if (coverage) {
    const hook = `import {createCoverage} from '/player/coverage.js';
const rustModule = await WebAssembly.compileStreaming(fetch('/player/region-worker.wasm'));
const coverage = createCoverage(rustModule);
window.rustCoverage = coverage.snapshot;
`;
    const source = hook + parts.join('await this.assemble(coverage.inspect(fragments))');
    return (route, body) => route === path ? source : body;
  }
  const pipeline = isPipeline(pass);
  if (pipeline) routes.set('/player/pipeline.js', 'test/rust-regions/pipeline.js');
  let marker = '';
  if (mode === 'hits') {
    routes.set('/player/marker.js', 'test/gpr-traffic/emit.js');
    // Retain the allocation for the lifetime of the engine. Even after
    // profiling, a mapped fragment can still reach its first edit.
    marker = `import {instrumentSites} from '/player/marker.js';
const core = window.EJS_emulator.Module;
const names = ${pipeline ? 'stages' : "['" + pass + "']"};
const address = core._malloc(8 * names.length) >>> 0;
if (!address || address % 8) throw Error('Cannot allocate Rust execution counter');
const view = () => new BigUint64Array(core.HEAPU8.buffer, address, names.length);
view().fill(0n);
window.rustHits = () => ${pipeline ?
  'stageCounts(stages.map((_, i) => Number(Atomics.load(view(), i))))' : 'Number(Atomics.load(view(), 0))'};
function mark(fragment, offset, stage = names[0]) {
  // A fragment may have several independent bypasses or loop backedges.
  if (${research}) {
    if (!Array.isArray(stage) || stage[0] !== offset) throw Error('Missing ${pass} edges');
    return instrumentSites({...fragment, sites:stage.map(at => ({offset:at,address,edge:true}))});
  }
  const i = names.indexOf(stage);
  if (i < 0) throw Error('Invalid Rust probe');
  // Count a conditional transfer only when the bypass is taken.
  const edge = ['forward', 'repeat', 'edge', 'escape'].includes(stage) && fragment.code[offset] === 0x0d;
  return instrumentSites({...fragment, sites:[{offset, address:address + 8 * i, edge}]});
}`;
  }
  const name = pass !== 'batch' ? 'RegionPipeline' : mode === 'hits' ? 'CheckedBatch' : 'BatchPipeline';
  const factory = pipeline ? `import {${name}, stages, stageCounts} from '/player/pipeline.js';` :
    "import {RegionLowering} from '/player/lower.js';";
  const callback = marker ? 'mark' : 'undefined';
  const hook = `${factory}
${marker}
const rustModule = await WebAssembly.compileStreaming(fetch('/player/region-worker.wasm'));
const rust = ${pipeline ? `new ${name}(rustModule, ${callback})` :
    `new RegionLowering(rustModule, ${callback}, '${pass}')`};
window.rustReport = () => ({...rust.report(), mode:'${mode}', pass:'${pass}'});
`;
  const source = hook + parts.join('await this.assemble(fragments.map(f => rust.lower(f)))');
  return (route, body) => route === path ? source : body;
}
