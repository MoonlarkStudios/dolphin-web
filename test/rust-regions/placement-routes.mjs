// SPDX-License-Identifier: GPL-2.0-or-later
// The ordinary optimizer still performs translation, entry claiming, key
// construction and installation. No planner code enters the shipped files.
import {readFileSync} from 'node:fs';

const moduleNames = ['placement','placement-proof','placement-tables','expressions','expression-packets','expression-paths'];
const release = 'compiler/target/wasm32-unknown-unknown/release/';
const binary = release+'region_placement.wasm';
const batchWorker = release+'region_worker.wasm';
const batchModules = ['pipeline','lower','relocations','swap'];
const sourceOf = name => 'test/rust-regions/'+name+'.js';
export const placementLabInputs = [binary,...moduleNames.map(sourceOf)];
export const placementInputs = [...placementLabInputs,batchWorker,...batchModules.map(sourceOf)];

// The private lab imports an initially empty binding. Only explicit setup
// in this exact snapshot enables it. The benchmark always requires setup.
export function placementHooks(optimizer,translator,lab = false) {
  const prefix = lab ? "import {labPlacement} from '../placement/setup.js';\n" : '';
  const study = lab ? 'labPlacement?.' : 'globalThis.placementStudy.';
  const patch = (source,anchor,extra,before = false) => {
    if (source.split(anchor).length !== 2) throw Error('Unrecognized placement hook');
    return source.replace(anchor,before ? extra+'\n'+anchor : anchor+'\n'+extra);
  };
  let source = patch(optimizer,'groups.push(...groupRegions(m, order, { maxFunctions: this.maxFunctions }));',
    study+'group(m,groups);');
  source = patch(source,'if (!result.fragments.length && result.refused.length &&',
    'if (!result.fragments.length) '+study+'capture(unit,result,[]);',true);
  source = patch(source,'const fragments = claimEntries(result.fragments);',
    study+'capture(unit,result,fragments);');
  const grow = patch(translator,'continuations.push(next.fragment);',
    study+'continuation(f.entry,next.fragment);',true);
  return [prefix+source,prefix+grow];
}

export function placementRoutes(routes,batch = false,diagnostic,worker = batchWorker) {
  routes.set('/player/placement.wasm',binary);
  for (const name of moduleNames) routes.set('/player/'+name+'.js',sourceOf(name));
  const optimizer = '/player/devices/aot-optimizer.js';
  const translator = '/player/devices/aot-orchestrator.js';
  const [original,grow] = placementHooks(readFileSync(routes.get(optimizer),'utf8'),
    readFileSync(routes.get(translator),'utf8'));
  let source = original;
  if (batch) {
    routes.set('/player/region-worker.wasm',worker);
    for (const name of batchModules) routes.set('/player/'+name+'.js',sourceOf(name));
  }
  if (batch || diagnostic) {
    const parts = source.split('await this.assemble(fragments)');
    if (parts.length !== 2 || !parts[0].includes('globalThis.placementStudy.capture(unit,result,fragments);'))
      throw Error('Unexpected placement assembly hook');
    // The diagnostic must see both patched modules and own the one
    // assembly call. Lowering here too would consume the claims twice.
    if (diagnostic) return diagnostic(optimizer,parts,{translator:grow,batch});
    source = parts.join('await this.assemble(globalThis.placementStudy.lower(fragments))');
  }
  return (path,bytes) => path === optimizer ? source : path === translator ? grow : bytes;
}

// The direct compilers share these imports in the optimizer's module scope.
export function ownerImports(routes,probe) {
  if (probe) routes.set('/player/marker.js','test/gpr-traffic/emit.js');
  return `import {coreAotKeyParts,coreHeapBases} from './aot-orchestrator.js';
import {regionHash} from './aot-plan.js';
${probe ? "import {instrumentSites} from '/player/marker.js';" : ''}
`;
}

// Capture immediately after each successful translation, before another
// call can reuse the analyzer buffer. Assembly receives the original
// claims and the single audited batch result, in the same owner order.
export function placementOwnerRoutes(routes,worker,study,setup,{assemble = false,cpp = false,remember = false} = {}) {
  if (cpp && !assemble || remember !== (study === 'cumulativeScalarStudy') || !(assemble ? study === 'privateReturnStudy' :
      ['registerRunStudy','loadGroupStudy','publicPairStudy','cumulativeLoadStudy','cumulativeEndianStudy',
        'cumulativeScalarStudy'].includes(study)))
    throw Error('Unknown placed owner study');
  return placementRoutes(routes,true,(optimizer,parts,{translator}) => {
    const result = '  return { entry: f.entry, fragment: { entry, entries, code: m.HEAPU8.slice(at, at + codeLength), relocs, layout, ...(heapBases ? { heapBases } : {}) } };';
    if (translator.split(result).length !== 2) throw Error('Unexpected placed owner translation');
    const capture = result.replace('return ', 'const result = ') +
      '\n  globalThis.'+study+'.capture(m, f, result);\n  return result;';
    let grow = translator.replace(result,capture);
    if (assemble) {
      const next = 'continuations.push(next.fragment);';
      if (grow.split(next).length !== 2) throw Error('Unexpected owner continuation');
      grow = grow.replace(next,'globalThis.'+study+'.continuation(f.entry);\n'+next);
    }
    // The post-growth record carries continuations and budget exhaustion
    // that were not visible when the original analyzer buffer was live.
    if (assemble || remember) {
      const accepted = 'if (r.fragment) fragments.push(r.fragment, ...(r.continuations ?? []));';
      if (parts[0].split(accepted).length !== 2) throw Error('Unexpected owner acceptance');
      parts[0] = parts[0].replace(accepted,'globalThis.'+study+'.remember(batch[n], r);\n        '+accepted);
    }
    // The C++ control supplies the very same claim twice. It serves the
    // worker to check one shadow group but never lowers installed code.
    const args = cpp ? 'fragments, fragments' : 'fragments, globalThis.placementStudy.lower(fragments)';
    const source = setup+parts.join(assemble ?
      'await globalThis.'+study+'.assemble('+args+', unit, group => this.assemble(group))' :
      'await this.assemble(globalThis.'+study+'.lower('+args+'))');
    return (route,body) => route === optimizer ? source :
      route === '/player/devices/aot-orchestrator.js' ? grow : body;
  },worker);
}

export async function preparePlacement({apply,data,explain = false,batch = false,run,probe,pair,returns,loads,
  cumulativeLoad,endian,scalar}) {
  const profile = JSON.parse(data);
  const marked = probe === 'returns';
  const joint = cumulativeLoad !== undefined;
  if (endian !== undefined || scalar !== undefined) {
    const study = scalar !== undefined ? 'scalar' : 'endian';
    const id = scalar !== undefined ? scalar : endian;
    const diagnostic = id === 'P' || id === 'H';
    if (!['P','H','A','B','C','D'].includes(id) || explain !== diagnostic || !apply || !batch ||
        scalar !== undefined && (endian !== undefined || !Array.isArray(profile.owners)) ||
        !Number.isInteger(profile.publicPair?.entry) || joint ||
        [run,probe,pair,returns,loads,profile.privateReturn,profile.registerRun,profile.loadGroup]
          .some(v => v !== undefined) ||
        window.endianSelection || window.endianStudy || window.cumulativeEndianStudy ||
        window.scalarSelection || window.scalarStudy || window.cumulativeScalarStudy)
      throw Error('Invalid '+study+' placement');
    pair = diagnostic ? 'hits' : 'timing';
  }
  if (joint) {
    const {loadGroup,publicPair} = profile;
    if (!['probe','A','B','C','D'].includes(cumulativeLoad) || explain !== (cumulativeLoad === 'probe') ||
        !apply || !batch || profile.scene !== 'D' || !Number.isInteger(publicPair?.entry) ||
        !Array.isArray(loadGroup?.owners) || loadGroup.owners.includes(publicPair.entry) ||
        [run,probe,pair,returns,loads,profile.privateReturn,profile.registerRun].some(v => v !== undefined) ||
        window.publicPairSelection || window.publicPairStudy || window.loadGroupSelection || window.loadGroupStudy ||
        window.cumulativeLoadSelection || window.cumulativeLoadStudy)
      throw Error('Invalid cumulative load placement');
  }
  if (marked || returns !== undefined) {
    if (run !== undefined || pair !== undefined || !apply || batch !== (returns !== 'cpp') ||
        explain !== marked || (marked ? returns !== undefined :
          probe !== undefined || !['cpp','original','copy','budget'].includes(returns)) ||
        profile.scene !== 'D' || !profile.privateReturn || profile.loadGroup !== undefined ||
        profile.publicPair !== undefined || profile.registerRun !== undefined ||
        window.privateReturnSelection || window.privateReturnStudy)
      throw Error('Missing private return placement');
  } else if (profile.privateReturn !== undefined) throw Error('Unexpected private return profile');
  if (pair !== undefined) {
    if (!['control','timing','hits'].includes(pair) || (pair === 'hits') !== explain ||
        run !== undefined || probe !== undefined || !apply || !batch || !profile.publicPair ||
        profile.registerRun !== undefined || profile.loadGroup !== undefined ||
        window.publicPairSelection || window.publicPairStudy)
      throw Error('Missing public pair placement');
  } else if (!joint && profile.publicPair !== undefined) throw Error('Unexpected public pair profile');
  if (probe !== undefined && probe !== 'returns' || loads !== undefined) {
    if (run !== undefined || pair !== undefined || returns !== undefined || !apply || !batch ||
        (probe === 'loads' ? !explain || loads !== undefined :
          probe !== undefined || explain || !['neither','first','second','both'].includes(loads)) ||
        profile.scene !== 'D' || !profile.loadGroup || profile.registerRun !== undefined ||
        window.loadGroupSelection || window.loadGroupStudy)
      throw Error('Missing load group placement');
  } else if (!joint && profile.loadGroup !== undefined) throw Error('Unexpected load group profile');
  const [{placement},{placementProof,placementBatch},{instance}] = await Promise.all([
    import('/player/placement.js'),import('/player/placement-proof.js'),
    WebAssembly.instantiateStreaming(fetch('/player/placement.wasm'))
  ]);
  if (window.placementStudy) throw Error('Duplicate placement setup');
  const compare = explain ? (await import('/player/placement-tables.js')).placementTables : undefined;
  const heap = () => window.EJS_emulator.Module.HEAPU8;
  const tables = compare?.(heap);
  if (joint) window.cumulativeLoadSelection = {
    mode:cumulativeLoad,publicPair:profile.publicPair,loadGroup:profile.loadGroup
  };
  if (endian !== undefined) window.endianSelection = endian;
  if (pair !== undefined) window.publicPairSelection = {mode:pair,recipe:profile.publicPair};
  if (probe === 'loads') window.loadGroupSelection = profile.loadGroup;
  if (loads !== undefined) window.loadGroupSelection = {mode:loads,recipe:profile.loadGroup};
  if (marked || returns !== undefined)
    window.privateReturnSelection = {mode:marked ? 'probe' : returns,recipe:profile.privateReturn};
  let join;
  if (run !== undefined) {
    if (!apply || !batch || !profile.registerRun || window.registerRunSelection)
      throw Error('Missing register run placement');
    const recipe = profile.registerRun;
    if (run !== 'separate') {
      const {joinGroups} = await import('/player/register-join.js');
      join = joinGroups(recipe.groups);
    }
    window.registerRunSelection = {mode:run,recipe};
  } else if (profile.registerRun !== undefined) throw Error('Unexpected register run profile');
  const bind = proof => placement(profile,apply,instance.exports,proof,join);
  if (!batch) {
    window.placementStudy = bind(placementProof(tables));
    return;
  }
  const [{BatchPipeline,CheckedBatch},module] = await Promise.all([
    import('/player/pipeline.js'),WebAssembly.compileStreaming(fetch('/player/region-worker.wasm'))
  ]);
  const pipeline = explain ? new CheckedBatch(module,fragment => fragment) : new BatchPipeline(module);
  window.placementStudy = placementBatch(bind,tables,pipeline,explain,compare?.(heap));
  // Reuse the exact compiled worker and validated frozen placement profile.
  if (scalar !== undefined) window.scalarSelection = {id:scalar,batchCompiler:module,
    entries:profile.owners.filter(o => o.cpuUs > 0).map(o => o.entry)};
}
