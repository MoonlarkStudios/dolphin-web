// SPDX-License-Identifier: GPL-2.0-or-later
// Bind each marked direct compilation to an independently verified B/D
// preparation. Hold the source, call recipe and final group fixed on all
// launches, even when the experiment changes the caller's Wasm frame.
import {isDeepStrictEqual as same} from 'node:util';
import {leafHits} from './call-study.mjs';
import {parentOutcomes} from './parent-exit-study.mjs';
import {checkBlockInputs,checkBlockProbes,checkCompiler,checkLowering} from './gameplay.mjs';
import {verifyPlacement} from './placement-match.mjs';

const digest = n => typeof n === 'string' && /^[a-f0-9]{64}$/.test(n);
const check = (ok,stage) => { if (!ok) throw Error('Placed call failed at '+stage); };
const registerChannel = design => design === 'registerSave' ? 'rustSave' :
  design === 'registerRestore' ? 'rustRestore' : undefined;

export function variant({id,scene},design = 'placedCalls') {
  const register = registerChannel(design);
  check(register ? scene === 'D' : design === 'placedCalls','design');
  check(['D','E'].includes(scene) && ['H','P','B','L','D','R'].includes(id),'arm');
  const probe = id === 'H' || id === 'P';
  const batch = ['P','D','R'].includes(id);
  const parent = scene === 'E', control = id === 'B' || id === 'D';
  const pass = register ? design :
    parent ? control ? 'parentTriple' : 'parentInline' : control ? 'leafJoint' : 'leafInline';
  return {probe,batch,parent,control,pass,mode:probe ? 'hits' : control ? 'control' : 'timing'};
}

function registerHits(counts,rustHits) {
  const {hot,fallback} = counts ?? {};
  check(counts && Object.keys(counts).length === 2 && Number.isSafeInteger(hot) && hot > 0 &&
    Number.isSafeInteger(fallback) && fallback >= 0 && Number.isSafeInteger(rustHits) &&
    rustHits === hot+fallback,'register probes');
  return {hot,fallback};
}

export function placedEvidence({config,grouped},recipe,selection,design = 'placedCalls') {
  const register = registerChannel(design);
  const {owners,edges} = register ? {owners:1,edges:1} : selection;
  const probes = new Map(), sizes = new Map();
  let prior, emission;
  return (trial,row) => {
    const {probe,batch,parent,control,pass} = variant(trial,design);
    const expected = batch ? config.weighted : grouped;
    const {guest:g,preparation:{prepared:p}} = row;
    checkCompiler(p.regionCompiler);
    const {rust,placement,blockInputs,call} = p;
    const {proof,plan,applied} = placement;
    const {insertion,...membership} = register ? {insertion:p.insertion} : call;
    const {tables,...input} = proof;
    const {codeBytes,bytes} = expected.regions;
    const growth = p.codeBytes-codeBytes;
    if (register) check(!('call' in p) && digest(recipe) && !selection &&
      (control || insertion?.source === recipe),'profiled register source');
    else check(!('insertion' in p) && owners === (parent ? 3 : 2) && !selection.originalLocal &&
      digest(recipe) && digest(call.inventory) && call.recipe === recipe && call.placed === true &&
      call.grouped === true && call.triple === (parent ? true : undefined) &&
      call.local === selection.edges && call.edges === selection.edges &&
      call.redirects === undefined && call.singletons === undefined,'source group');
    check(Number.isSafeInteger(growth) && (control ? growth === 0 : growth > 0) &&
      p.bytes === bytes+growth && g.regions.bytes === p.codeBytes &&
      g.regions.installed === p.modules && g.regions.mapped === p.entries &&
      ['declined','invalid','stale'].every(k => p[k] === 0) &&
      ['study','outline','blockSelection','rustSource','chainStub'].every(k => !(k in p)),'installation');
    // The proof covers all translations, even fully dropped owners.
    // The audited batch input counts only claimed bodies, on both arms.
    checkBlockInputs({modules:p.modules,blockInputs},prior?.blockInputs);
    check(blockInputs.fragments === proof.claimed && blockInputs.captured >= owners &&
      blockInputs.bytes === config.weighted.batch.inputBytes,'block totals');
    checkLowering(control ? 'cpp' : probe ? 'hits' : 'rust',rust,pass);
    if (control) check(insertion === undefined,'control');
    else {
      check(rust.fragments === proof.claimed && rust.blocks === edges &&
        rust.inputBytes === (batch ? placement.batch?.outputBytes : blockInputs.bytes) &&
        growth >= rust.outputBytes-rust.inputBytes && digest(insertion?.body) &&
        digest(insertion.emission),'insertion');
      // Five-pass lowering can shift the restore's insertion point. Compare
      // the emitted prefix across batches and the body and offset within each.
      emission ??= insertion.emission;
      check(emission === insertion.emission,'direct emission');
    }
    prior ??= {membership,blockInputs,input};
    check(same(prior.membership,membership) && same(prior.input,input),'changed source');
    const raw = {proof:input,plan,applied,batch:placement.batch,planDigest:p.planDigest};
    const base = {...p,codeBytes,bytes};
    if (probe) {
      verifyPlacement({...config,combined:batch,apply:true,weighted:expected},
        {...placement,planDigest:p.planDigest},base);
      check(!probes.has(batch),'duplicate probe');
      probes.set(batch,{raw,insertion,rust,code:p.codeBytes});
      const keys = register ? ['rustHits',register] :
        parent ? ['rustCall','rustHits','rustParentExits'] : ['rustLeaf','rustHits'];
      check(!Object.keys(row).some(k => k.startsWith('rust') && !keys.includes(k)),'probe channel');
      return register ? registerHits(row[register],row.rustHits) : parent ? parentOutcomes(row) : leafHits(row);
    }
    const marked = probes.get(batch);
    check(marked && same(marked.raw,raw) && !tables && !('audit' in placement) &&
      !('outputTables' in placement) && !Object.keys(row).some(k => k.startsWith('rust')) &&
      Object.entries(expected.regions).every(([k,n]) => base[k] === n),'timing receipt');
    if (!control) {
      check(same(insertion,marked.insertion) && same(rust,{...marked.rust,mode:'timing'}),'marked body');
      checkBlockProbes(marked.code,p.codeBytes,register ? 2 : parent ? 7 : 4*edges);
    }
    check(!sizes.has(trial.id) || sizes.get(trial.id) === p.codeBytes,'installed size');
    sizes.set(trial.id,p.codeBytes);
  };
}
