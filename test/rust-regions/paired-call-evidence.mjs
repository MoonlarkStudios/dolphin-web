// SPDX-License-Identifier: GPL-2.0-or-later
// Fixed weighted placement and five-pass output in every browser arm.
// Markers run separately on the same edits observed in the timings.
import {createHash} from 'node:crypto';
import {isDeepStrictEqual as same} from 'node:util';
import {pairedCallPlan} from './call-groups.js';
import {checkBlockInputs,checkBlockProbes,checkCompiler,checkLowering} from './gameplay.mjs';
import {verifyPlacement} from './placement-match.mjs';

const digest = n => typeof n === 'string' && /^[a-f0-9]{64}$/.test(n);
const check = (ok,stage) => { if (!ok) throw Error('Paired call failed at '+stage); };
const variants = {B:'pairOriginal',L:'pairDirect',D:'pairInline',R:'pairCarry',
  H:'pairDirect',P:'pairInline',U:'pairCarry'};

export function pairedVariant({id,scene}) {
  check(['A','B'].includes(scene) && typeof id === 'string' && Object.hasOwn(variants,id),'arm');
  const control = id === 'B', probe = ['H','P','U'].includes(id);
  return {pass:variants[id],probe,control,batch:true,mode:probe ? 'hits' : control ? 'control' : 'timing'};
}

function observations({rustHits,rustPairs},direct) {
  // A refused inline attempt can still enter the published callee.
  // Count markers, without treating them as disjoint call outcomes.
  const keys = ['hot','cold','interpreted','fallback','inlineHot','inlineCold','refused'];
  check(rustPairs && Object.keys(rustPairs).length === keys.length &&
    keys.every(k => Number.isSafeInteger(rustPairs[k]) && rustPairs[k] >= 0) &&
    Number.isSafeInteger(rustHits) && rustHits === keys.reduce((n,k) => n+rustPairs[k],0) &&
    (direct ? rustPairs.hot > 0 && keys.slice(4).every(k => rustPairs[k] === 0) :
      rustPairs.inlineHot > 0),'execution');
  return rustPairs;
}

export function pairedEvidence({config},recipe,selection) {
  const {recipe:claimed,...payload} = selection;
  check(digest(recipe) && claimed === recipe && config.combined &&
    recipe === createHash('sha256').update(JSON.stringify(payload)).digest('hex'),'recipe');
  pairedCallPlan(selection);
  const expected = config.weighted;
  const {codeBytes,bytes} = expected.regions;
  const probes = new Map(), sizes = new Map();
  let prior;
  return (trial,row) => {
    const {pass,probe,control} = pairedVariant(trial);
    const direct = pass === 'pairDirect';
    const {guest:{regions},preparation:{prepared:p}} = row;
    checkCompiler(p.regionCompiler);
    const {rust,placement,blockInputs,call} = p;
    const {insertion,forwarded,...membership} = call;
    check(trial.scene === selection.scene && digest(call.inventory) &&
      same(membership,{recipe,inventory:call.inventory,placed:true,grouped:true,edges:1,local:1}) &&
      Number.isSafeInteger(forwarded) && forwarded >= 0 && forwarded <= 32 &&
      (forwarded > 0) === (pass === 'pairCarry'),'source group');
    const growth = p.codeBytes-codeBytes;
    check(Number.isSafeInteger(growth) && (control ? growth === 0 : growth > 0) &&
      p.bytes === bytes+growth && regions.bytes === p.codeBytes &&
      regions.installed === p.modules && regions.mapped === p.entries &&
      ['declined','invalid','stale'].every(k => p[k] === 0) &&
      ['study','outline','blockSelection','rustSource','chainStub','insertion'].every(k => !(k in p)),
      'installation');

    // blockInputs measures original post-claim bytes. Only the new edits
    // are charged against the independently audited batch output.
    checkBlockInputs({modules:p.modules,blockInputs},prior?.blockInputs);
    const {proof,plan,applied,batch} = placement;
    const {tables,...input} = proof;
    const raw = {proof:input,plan,applied,batch,planDigest:p.planDigest};
    check(blockInputs.fragments === proof.claimed && blockInputs.captured >= 2 &&
      blockInputs.bytes === expected.batch.inputBytes,'block totals');
    const base = {...p,codeBytes,bytes};
    const shared = {membership,blockInputs,raw};
    check(!prior || same(shared,prior),'changed inputs');
    checkLowering(control ? 'cpp' : probe ? 'hits' : 'rust',rust,pass);
    if (control) check(!('insertion' in call),'control');
    else check(rust.fragments === proof.claimed && rust.inputBytes === batch.outputBytes &&
      growth >= rust.outputBytes-rust.inputBytes && digest(insertion?.body) &&
      digest(insertion.emission) && digest(insertion.callee) && Object.keys(insertion).length === 3,
      'direct edit');

    const diagnostics = Object.keys(row).filter(k => k.startsWith('rust'));
    if (probe) {
      verifyPlacement({...config,apply:true},{...placement,planDigest:p.planDigest},base);
      check(!probes.has(pass) && !sizes.size && diagnostics.length === 2 &&
        diagnostics.includes('rustHits') && diagnostics.includes('rustPairs'),'probe channel');
      for (const other of probes.values()) {
        check(other.insertion.callee === insertion.callee && other.insertion.body !== insertion.body &&
          other.insertion.emission !== insertion.emission,'distinct edits');
        // Both edited callers add a second four-byte local declaration
        // and their own code to the unchanged target.
        if (direct || other.rust.pass === 'pairDirect')
          check((direct ? other.rust.outputBytes-rust.outputBytes :
            rust.outputBytes-other.rust.outputBytes) > 4,'caller growth');
      }
      const counts = observations(row,direct);
      prior ??= structuredClone(shared);
      probes.set(pass,structuredClone({insertion,rust,forwarded,code:p.codeBytes}));
      return counts;
    }

    check(probes.size === 3 && !diagnostics.length && tables === undefined &&
      !('audit' in placement) && !('outputTables' in placement) &&
      Object.entries(expected.regions).every(([k,v]) => base[k] === v),'timing receipt');
    if (!control) {
      const marked = probes.get(pass);
      check(same(marked.insertion,insertion) && marked.forwarded === forwarded &&
        same({...marked.rust,mode:'timing'},rust),'marked body');
      checkBlockProbes(marked.code,p.codeBytes,direct ? 4 : 7);
    }
    check(!sizes.has(pass) || sizes.get(pass) === p.codeBytes,'installed size');
    sizes.set(pass,p.codeBytes);
  };
}
