// SPDX-License-Identifier: GPL-2.0-or-later
// Complete-module comparison. The captured instructions are recompiled,
// never installed or invoked. All returned measurements are aggregates.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {isDeepStrictEqual as same} from 'node:util';
import {readSelection} from '../desktop/machine/compare.mjs';
import {readRegion} from '../desktop/machine/fallback-census.mjs';
import {allocation} from '../desktop/machine/fallback-counts.mjs';
import {literalLoad} from '../desktop/machine/native-paths.mjs';
import {callerInlining} from '../desktop/machine/path-inlining.mjs';
import {instrumentSites} from '../gpr-traffic/emit.js';
import {machineChrome} from './machine-chrome.mjs';
import {privateReturnBuilder} from './private-return.js';
import {verifyReturnGroup} from './private-return-link.mjs';
import {returnSites} from './private-return-replay.mjs';
import {rebuildGroup,retainedGroup} from './retained-group.mjs';
import {bindReturnProbe,returnProof} from './return-live.js';
import {returnArms} from './return-routes.mjs';

function check(ok,where) {
  if (!ok) throw Error('Return module failed at '+where);
}

function checkMetadata(original,copy,budget,edge,edits,{regionHeapOfBytes,patchRegionHeap}) {
  const variants = [original,copy,budget];
  const modules = variants.map(bytes => new WebAssembly.Module(bytes));
  for (const name of ['region-layout','region-entries','region-entry-fragments']) {
    const sections = modules.map(m => WebAssembly.Module.customSections(m,name));
    check(sections[0].length === 1 && sections.every(values => same(values,sections[0])),'metadata');
  }
  const indices = verifyReturnGroup(original,copy,budget,edge,edits);
  // Independently exercise every relocation, including cloned ones.
  // A stale relocation can leave the first assembly unchanged.
  const heap = regionHeapOfBytes(original);
  const other = {ramBase:0x20000,l1Base:0x30000};
  check(heap && other.ramBase !== heap.ramBase && other.l1Base !== heap.l1Base,'bases');
  const rebased = variants.map(bytes => {
    const moved = patchRegionHeap(bytes,other);
    check(same(patchRegionHeap(moved,heap),bytes),'heap round trip');
    return moved;
  });
  check(same(verifyReturnGroup(...rebased,edge,edits),indices),'rebased slots');
  return indices;
}

// Inspect each target as its own root in a fresh browser. Counts here
// describe a static allocation, including untaken exits.
async function calleeCode(path,out,browser,bytes,index) {
  const module = readRegion(bytes);
  const body = {index,name:module.names.get(index),wasmBytes:module.bodies.get(index).code.length,
    digest:createHash('sha256').update(bytes).digest('hex')};
  const trace = await machineChrome(path,index,out,{traceInlining:true});
  const {evidence,text} = readSelection({browser},body,out);
  check(!evidence.noInline && trace.nodes === evidence.nodes &&
    same(trace.inlining,evidence.inlining),'callee trace');
  const {counts} = allocation(text,new Set(module.entries));
  return {instructionBytes:evidence.instructionBytes,nodes:evidence.nodes,decisions:evidence.inlining.length,
    innerTails:evidence.inlining.filter(e => e.tail && e.target === module.inner).length,
    blocks:counts.chrome.blocks,allocatedCalls:counts.calls,stack:counts.stackMoves,state:counts.stateLike,
    control:counts.control,frame:counts.frame};
}

// Select only the direct call to the literal load. Reject ambiguous
// owners, alternate entries and ties independently on both captures.
export function returnRecipe({group,control,probe}) {
  const lead = control.profile.bodies[0];
  const sites = returnSites(probe.profile.bodies).sites.filter(s =>
    s.eligible && s.caller === lead.id && s.hits >= 10_000_000 &&
    group.some(b => b.id === s.callee && literalLoad(b)));
  check(sites.length === 1 && group.some(b => b.id === lead.id && b.entries[0] === lead.entry),'recipe');
  const [{pc,callee}] = sites;
  return {owners:group.map(b => b.entries[0]),caller:lead.entry,
    callee:probe.profile.bodies[callee].entries[0],pc};
}

// Repeat the translations, using the same short-lived packet publication
// as the browser hook. The assembler returns bytes to the check only.
async function admission(retained,context,api,recipe,proof) {
  const {core,worker,census} = context;
  const lowering = new WebAssembly.Module(retained.worker);
  const bad = structuredClone(proof);
  bad.marked.digest = bad.original.digest;
  const bind = (expected = proof) => bindReturnProbe(core.module,api,{worker,census,lowering},
    {...recipe,proof:expected},instrumentSites);
  const live = bind(), refused = bind(), order = bind(), changed = bind(), late = bind();
  const mismatch = bind(bad), differentLink = bind(), interrupted = bind();
  const probes = [live,refused,order,changed,late,mismatch,differentLink,interrupted];
  const timing = Object.values(returnArms).map(mode => [mode,bindReturnProbe(core.module,
    api,{worker,census,lowering},{...recipe,proof},undefined,mode)]);
  const observers = [...probes,...timing.map(([,probe]) => probe)];
  let final,partial;
  const {claims,lowered} = await rebuildGroup(retained,context,job => {
    const {entry,hash,ranges,fragment} = job;
    const plan = {entry,hash,ranges};
    for (const probe of observers) {
      probe.capture(core.module,plan,{entry,fragment});
      const result = {entry,fragment};
      if (entry === recipe.caller && probe === late) final = result;
      if (entry === recipe.callee && probe === refused) {
        partial = () => refused.remember(plan,{entry,fragment,budgetRefused:1});
        continue;
      }
      probe.remember(plan,result);
    }
  });
  const unit = {members:claims.map(({entry}) => ({entry}))};
  const bytes = await live.assemble(claims,lowered,unit,async group => api.assemble(structuredClone(group)));
  check(bytes.length === proof.marked.bytes && same(live.report(),{mode:'probe',proof}) &&
    same(live.snapshot(),[0,0,0,0]),'admission');
  for (const [mode,probe] of timing) {
    const input = mode === 'cpp' ? claims : lowered;
    let links = 0;
    const linked = await probe.assemble(claims,input,unit,async group => {
      ++links;
      if (mode === 'cpp' || mode === 'original') check(group === input,'control');
      return api.assemble(structuredClone(group));
    });
    check(links === 1 && linked.length === proof[mode].bytes && !('snapshot' in probe) &&
      same(probe.report(),{mode,proof}),'timing');
  }

  // Refuse stale jobs even when the owner was valid at capture and
  // even when the failure happens while the assembly promise is pending.
  const unexpected = () => assert.fail('Unexpected private return link');
  assert.throws(partial,/translation/);
  await assert.rejects(order.assemble(claims.toReversed(),lowered,unit,unexpected),/roster/);
  const i = recipe.owners.indexOf(recipe.caller);
  const drift = lowered.with(i,{...lowered[i],code:lowered[i].code.with(-1,0)});
  await assert.rejects(changed.assemble(claims,drift,unit,unexpected),/lowered frame/);
  await assert.rejects(mismatch.assemble(claims,lowered,unit,unexpected),/probe at proof/);
  await assert.rejects(late.assemble(claims,lowered,unit,async group => {
    const output = api.assemble(group);
    final.codeChanged = true;
    return output;
  }),/stale source/);
  await assert.rejects(differentLink.assemble(claims,lowered,unit,async () => bytes),/probe at assembly/);
  assert.throws(() => interrupted.continuation(recipe.caller),/probe at state/);
  for (const stopped of probes.slice(1)) {
    assert.throws(() => stopped.report(),/probe at state/);
    assert.throws(() => stopped.snapshot(),/probe at snapshot/);
  }
}

// Force both candidate sites to compete on exactly the same public
// caller. One site per variant. Do not merge their resumes or costs.
export async function replayReturnModule(args,context) {
  const [,,,,,out] = args;
  const {worker,census,assembleSplit} = context;
  const retained = retainedGroup(args);
  const {group,control,probe} = retained.selection;
  const {bytes,claims,lowered,assembleBytes,entries,matched,gaps} = await rebuildGroup(retained,context);
  check(same(assembleBytes(lowered,assembleSplit),bytes) &&
    same(assembleBytes(claims,assembleSplit),assembleBytes(claims)),'unchanged link');
  const before = structuredClone(lowered);
  const build = privateReturnBuilder(worker,census);
  const lead = control.profile.bodies[0];
  const caller = group.findIndex(b => b.id === lead.id);
  const selected = returnSites(probe.profile.bodies).sites.filter(s =>
    s.eligible && s.caller === lead.id && s.hits >= 10_000_000);
  check(caller >= 0 && selected.length === 2,'leading caller');
  const details = async (label,bytes,split) => {
    if (!out) return {};
    const machine = await callerInlining(join(out,label),control,probe,1,{bytes,detail:true,split});
    return {machine};
  };
  if (out) mkdirSync(out,{mode:0o700});
  const original = {bytes:bytes.length,...await details('original',bytes)};
  const variants = [];
  const recipe = returnRecipe(retained.selection);
  const api = {...context.api,patchRegionHeap:context.patchRegionHeap,
    assemble:fragments => assembleBytes(fragments,assembleSplit)};
  let proof;
  for (const s of selected) {
    const ordinal = group[caller].entries.indexOf(s.pc);
    const callee = group.findIndex(b => b.id === s.callee);
    const edge = {caller,callee,ordinal};
    check(ordinal >= 0 && callee >= 0 && callee !== caller,'pair');
    const copy = build(lowered,s.pc,'copy'), budget = build(lowered,s.pc,'budget');
    check(copy?.caller === caller && budget?.caller === caller &&
      same(copy.edits,budget.edits) && same(lowered,before),'binding');
    const ordinary = assembleBytes(copy.fragments,assembleSplit);
    const fast = assembleBytes(budget.fragments,assembleSplit);
    if (s.pc === recipe.pc)
      proof = await returnProof(api,lowered,copy,budget,instrumentSites,claims);
    const indices = checkMetadata(bytes,ordinary,fast,edge,budget.edits,context);
    check(indices.callerIndex === lead.index,'caller');
    const ops = group[callee].ops.length;
    const sample = control.profile.bodies.find(b => b.id === s.callee);
    const calleePercent = sample ? 100*sample.ms/control.guest.thread.all.cpuMs : null;
    const inspect = (label,arm,index) => calleeCode(join(out,label+'.wasm'),
      join(out,label+'-callee-'+variants.length),control.row.result.browser,arm,index);
    const baseline = out ? {publicCode:await inspect('original',bytes,indices.publicIndex)} : {};
    async function report(mode,body,edit) {
      const split = {...indices,pc:s.pc,bodyBytes:edit.fragments[caller].code.length};
      const label = mode+'-'+variants.length;
      const result = {bytes:body.length,...await details(label,body,split)};
      if (out) result.privateCode = await inspect(label,body,indices.privateIndex);
      return result;
    }
    variants.push({ops,resumes:s.hits,calleePercent,...baseline,copy:await report('copy',ordinary,copy),
      budget:await report('budget',fast,budget)});
  }
  check(proof,'selection');
  await admission(retained,context,api,recipe,proof);
  return {scene:'D',owners:group.length,entries,matched,gaps,original,variants,proof};
}
