// SPDX-License-Identifier: GPL-2.0-or-later
import {isDeepStrictEqual as same} from 'node:util';
import {checkCompiler} from './gameplay.mjs';
import {returnArms as modes} from './return-routes.mjs';
import {loadArms} from './load-routes.mjs';

const digest = s => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
const positive = n => Number.isSafeInteger(n) && n > 0;
const other = ['blockInputs','blockSelection','call','study','outline','chainStub','insertion',
  'dispatchExit','registerRun','registerSetupMs','publicPair','gather'];
function check(ok,stage) {
  if (!ok) throw Error('Invalid private return evidence at '+stage);
}

// The validated probe binds the absolute translation and lowering digests
// in this link. Only the independent table and placement audits disappear
// in a timing row. The C++ arm omits all five lowering passes as well.
function timingEvidence({config,grouped},markedRow,arms,validate) {
  const marked = markedRow.preparation.prepared;
  const {audit,outputTables,proof:{tables,...input},batch,...common} = structuredClone(marked.placement);
  const cpp = {...common,proof:input}, weighted = {...cpp,batch};
  const {planDigest} = marked;
  check(config.combined && common.applied === true && audit && tables && outputTables &&
    digest(input.digest) && digest(batch?.digest) && batch.fragments === input.claimed &&
    digest(planDigest) && planDigest === config.weighted.planDigest && planDigest === grouped.planDigest,
    'probe placement');
  return ({id,scene,pass},row) => {
    check(typeof id === 'string' && Object.hasOwn(arms,id) && scene === 'D' && (pass === 1 || pass === 2),
      'arm');
    const mode = arms[id];
    const {guest,preparation:{prepared:p}} = row;
    const r = guest.regions;
    checkCompiler(p.regionCompiler);
    check(row.browser === config.browser && guest.thread?.all?.cpuProfile === undefined &&
      !('outlineCounts' in row) && !('privateExits' in row) &&
      ![...Object.keys(row),...Object.keys(p)].some(k => k.startsWith('rust')) &&
      other.every(k => !(k in p)),'channels');
    const growth = validate(p,mode);
    check(p.planDigest === planDigest && same(p.placement,mode === 'cpp' ? cpp : weighted),'placement');
    const base = (mode === 'cpp' ? grouped : config.weighted).regions;
    const expected = {...base,codeBytes:base.codeBytes+growth,bytes:base.bytes+growth};
    check(positive(p.codeBytes) && positive(p.bytes) && Object.entries(expected).every(([k,v]) => p[k] === v) &&
      r.installed === p.modules && r.queued === p.modules && r.mapped === p.entries && r.bytes === p.codeBytes &&
      ['declined','invalid','stale'].every(k => p[k] === 0 && (!(k in r) || r[k] === 0)),'installation');
  };
}

export function returnEvidence(reference,proof,markedRow) {
  const marked = markedRow.preparation.prepared;
  const modules = structuredClone(proof);
  const names = [...Object.values(modes),'marked'];
  check(same(marked.privateReturn,{mode:'probe',proof:modules}) &&
    Object.keys(modules).length === names.length && names.every(k =>
      positive(modules[k]?.bytes) && digest(modules[k].digest) && Object.keys(modules[k]).length === 2),
    'probe modules');

  return timingEvidence(reference,markedRow,modes,(p,mode) => {
    check(!('loadGroup' in p || 'loadSetupMs' in p),'channels');
    check(same(p.privateReturn,{mode,proof:modules}),'receipt');
    return mode === 'cpp' ? 0 : modules[mode].bytes-modules.original.bytes;
  });
}

// Each arm computes the same two candidates. Only the chosen subset reaches
// assembly. Match its actual fragments and framed module growth to replay.
export function loadEvidence(reference,proof,markedRow) {
  const {arms,sites,bytes,candidate,emission} = structuredClone(proof);
  const probe = markedRow.preparation.prepared.loadGroup;
  const names = Object.values(loadArms);
  const added = sites[0].added+sites[1].added;
  check(probe?.mode === 'probe' && probe.emission === emission && probe.added === added &&
    positive(probe.markers) && names.every(k => digest(arms[k].applied) && positive(arms[k].bytes)) &&
    new Set(names.map(k => arms[k].applied)).size === 4 &&
    arms.neither.bytes === bytes && arms.both.bytes === candidate && arms.both.applied === emission &&
    arms.first.bytes === bytes+sites[0].added+4 && arms.second.bytes === bytes+sites[1].added+4,
    'load modules');
  return timingEvidence(reference,markedRow,loadArms,(p,mode) => {
    check(!('privateReturn' in p || 'returnSetupMs' in p) &&
      Number.isFinite(p.loadSetupMs) && p.loadSetupMs >= 0,'channels');
    check(same(p.loadGroup,{mode,added,emission,markers:0,applied:arms[mode].applied}),'load receipt');
    return arms[mode].bytes-bytes;
  });
}
