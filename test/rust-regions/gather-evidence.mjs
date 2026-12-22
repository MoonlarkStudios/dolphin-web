// SPDX-License-Identifier: GPL-2.0-or-later
// Match the cumulative engineering link to the separately audited player.
// No historical timing contributes to the new comparison.
import {isDeepStrictEqual as same} from 'node:util';
import {checkCompiler} from './gameplay.mjs';
import {gatherBins,gatherNames} from './gather.js';
import {verifyPlacement} from './placement-match.mjs';

const modes = {A:'control',B:'timing',C:'control',D:'timing',P:'probe',H:'hits'};
const count = n => Number.isSafeInteger(n) && n >= 0;
function check(ok,stage) {
  if (!ok) throw Error('Invalid gather evidence at '+stage);
}

export function checkGatherCounts(data,hits) {
  check(data && Object.keys(data).length === gatherNames.length,'widths');
  let total = 0, selected = 0;
  for (const key of gatherNames) {
    const r = data[key];
    check(r && Object.keys(r).length === gatherBins.length && gatherBins.every(k => count(r[k])),
      'counter fields');
    check(r.calls === r.append+r.burst+r.other && r.port+r.crossing <= r.calls &&
      r.stats <= r.calls && (!r.crossing || key !== 'write_u8') &&
      r.selected <= Math.min(r.port,r.append,r.calls-r.stats) && !r.mismatch,'observed outcomes');
    total += r.calls;
    selected += r.selected;
  }
  check(total === hits && count(total) && selected > 0,'no eligible execution');
  return data;
}

export function gatherEvidence({config,grouped}) {
  const receipts = new Map(), sizes = new Map();
  let input, targets;
  return ({id,pass},row) => {
    const probe = id === 'P' || id === 'H';
    const batch = probe || id === 'C' || id === 'D';
    const control = id === 'A' || id === 'C';
    const expected = batch ? config.weighted : grouped;
    const {guest:{regions},preparation:{prepared:p}} = row;
    checkCompiler(p.regionCompiler);
    const {gather:g,placement} = p;
    check(config.combined && Object.hasOwn(modes,id) && probe === (pass === 0) &&
      g?.link === 1 && g.mode === modes[id] && g.modules === p.modules && g.bytes === p.codeBytes &&
      count(g.helpers) && g.helpers > 0 && g.helpers <= 3*g.modules && count(g.sites) && g.sites >= g.helpers &&
      typeof g.digest === 'string' && /^[a-f0-9]{64}$/.test(g.digest),'binding');
    const {codeBytes,bytes} = expected.regions;
    check(count(g.added) && (control ? g.added === 0 : g.added > g.helpers) &&
      p.codeBytes === codeBytes+g.added && p.bytes === bytes+g.added &&
      regions.bytes === p.codeBytes && regions.installed === p.modules && regions.mapped === p.entries &&
      ['declined','invalid','stale'].every(k => p[k] === 0) &&
      ['rust','blockInputs','call','study','outline','chainStub','insertion'].every(k => !(k in p)),
      'installation');
    const {proof,applied,plan,batch:lowered} = placement;
    const {tables,...original} = proof;
    const raw = {original,applied,plan,planDigest:p.planDigest};
    check(batch === !!lowered && (!input || same(raw,input)),'translation or placement changed');
    const shape = [g.digest,g.helpers,g.sites];
    // Lowering moves relocations but preserves their names and counts.
    // Bind even the two unlowered arms to the marked helper roster.
    check(!targets || same(targets,shape),'different helper targets');
    const diagnostics = Object.keys(row).filter(k => k.startsWith('rust'));
    const base = {...p,codeBytes,bytes};
    if (probe) {
      check(id === (receipts.size ? 'H' : 'P') && !receipts.has(id) && !sizes.size &&
        diagnostics.length === 2 && diagnostics.includes('rustGather') && diagnostics.includes('rustHits'),
        'probe order or channels');
      verifyPlacement({...config,apply:true},{...placement,planDigest:p.planDigest},base);
      if (id === 'H') check(same(receipts.get('P').lowered,lowered),'different probe batches');
      const counts = checkGatherCounts(row.rustGather,row.rustHits);
      input ??= structuredClone(raw);
      targets ??= shape;
      receipts.set(id,structuredClone({lowered,added:g.added}));
      return counts;
    }
    check(receipts.size === 2 && !diagnostics.length && !tables && !('audit' in placement) &&
      !('outputTables' in placement) && (!batch || same(receipts.get('H').lowered,lowered)) &&
      Object.entries(expected.regions).every(([k,v]) => base[k] === v) &&
      (!sizes.has(id) || sizes.get(id) === g.added) &&
      (id !== 'D' || receipts.get('H').added > g.added),'timing receipt');
    sizes.set(id,g.added);
  };
}
