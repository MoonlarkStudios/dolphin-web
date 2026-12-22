// SPDX-License-Identifier: GPL-2.0-or-later
// Weighted batch, then direct owner edits, then the audited FIFO assembler.
// Keep the joint selector private to the scene D benchmark.
import {gatherRoutes} from './gather-store.mjs';
import {loadSetup} from './load-routes.mjs';
import {ownerImports,placementOwnerRoutes} from './placement-routes.mjs';
import {publicPairSetup} from './public-pair-routes.mjs';

export const cumulativeLoadArms = Object.freeze({
  probe:Object.freeze({gather:'timing',pair:'hits',load:'probe'}),
  A:Object.freeze({gather:'control',pair:'control',load:'neither'}),
  B:Object.freeze({gather:'timing',pair:'timing',load:'neither'}),
  C:Object.freeze({gather:'timing',pair:'timing',load:'padded'}),
  D:Object.freeze({gather:'timing',pair:'timing',load:'both'})
});

// Count each load-group admission attempt once, not each of its three
// loads. The paired counters are mutually exclusive terminal paths.
export function cumulativeHits(loads,pairs) {
  const valid = (row,n) => Array.isArray(row) && row.length === n && Object.keys(row).length === n &&
    Array.from(row).every(v => Number.isSafeInteger(v) && v >= 0);
  if (!valid(loads,12) || !valid(pairs,4) || !pairs[0] || !loads[0] || !loads[6])
    throw Error('Invalid cumulative load counters');
  const hits = pairs.reduce((total,value) => total+value,loads[0]+loads[6]);
  if (!Number.isSafeInteger(hits)) throw Error('Invalid cumulative load total');
  return hits;
}

export function cumulativeLoadRoutes(routes,worker,analysis,census,mode) {
  if (typeof mode !== 'string' || !Object.hasOwn(cumulativeLoadArms,mode))
    throw Error('Unknown cumulative load arm');
  const {gather,pair,load} = cumulativeLoadArms[mode];
  const probe = mode === 'probe';
  const setup = ownerImports(routes,probe)+`
const selection = window.cumulativeLoadSelection;
if (selection?.mode !== '${mode}' || window.cumulativeLoadStudy)
  throw Error('Missing cumulative load selection');
const pairEntry = selection.publicPair.entry, loadLeader = selection.loadGroup.owners[0];
window.publicPairSelection = {mode:'${pair}',recipe:selection.publicPair};
window.loadGroupSelection = ${probe ? 'selection.loadGroup' : "{mode:'"+load+"',recipe:selection.loadGroup}"};
delete window.cumulativeLoadSelection;
`+publicPairSetup(routes,pair)+loadSetup(routes,analysis,census,load)+`
window.cumulativeLoadStudy = {
  capture(m,plan,result) {
    window.publicPairStudy.capture(m,plan,result);
    window.loadGroupStudy.capture(m,plan,result);
  },
  lower(claimed,lowered) {
    // The load binder requires the exact, ordered ten-owner roster.
    // Reject a shared assembly unit before either adapter issues a receipt.
    if (claimed[0]?.entry === loadLeader &&
        claimed.some(f => f.entry === pairEntry || f.entries.includes(pairEntry)))
      throw Error('Overlapping cumulative load owners');
    const paired = window.publicPairStudy.lower(claimed,lowered);
    return window.loadGroupStudy.lower(claimed,paired);
  }
};
`;
  const direct = placementOwnerRoutes(routes,worker,'cumulativeLoadStudy',setup);
  return gatherRoutes(routes,direct,gather);
}
