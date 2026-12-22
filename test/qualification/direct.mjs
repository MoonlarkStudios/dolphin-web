// SPDX-License-Identifier: GPL-2.0-or-later
// The baseline runs the same binder, then discards its successful draft.
// A marked run measures execution and cannot enter a timing comparison.
import {checkCompiler} from '../rust-regions/gameplay.mjs';
import {check,count,number,table} from './records.mjs';
import {guestWindow} from './romd/window.mjs';
import {directAbi,directMarkers} from './romd/direct-input.mjs';

const inputs = ['captured','packets','candidates','groups','fragments','matched','inputBytes'];
const sizes = ['fragments','changed','inputBytes','outputBytes'];
const installed = ['total','compiled','modules','entries','refused','deferred'];
const n = value => number(value,0);

export const directLabel = abi => abi === 'register_save_v1' ? 'register-save' : 'paired-single';

function receipt(row) {
  const {direct:d,regions:r,compiler:c} = row;
  const rust = row.variant === 'rust';
  check(d && typeof d.sha256 === 'string' && /^[a-f0-9]{64}$/.test(d.sha256) &&
    d.apply === rust && typeof d.mark === 'boolean' && row.placement == null &&
    (rust || row.variant === 'baseline'));
  const abi = directAbi(d);
  const keys = [...inputs,'changed','outputBytes',...(d.mark ? directMarkers(abi) : [])];
  const proof = Object.hasOwn(d,'ownerDigest');
  check((proof || abi === 'paired_v1') &&
    (!proof || (typeof d.ownerDigest === 'string' && /^[a-f0-9]{64}$/.test(d.ownerDigest))) &&
    Object.keys(d).length === keys.length+3+Number(proof)+Number(Object.hasOwn(d,'abi')) &&
    keys.every(k => count(d[k])) &&
    d.matched === 1 && (!d.mark || (rust && row.level === 'smoke' && row.diagnostics)) &&
    d.captured >= d.packets && d.packets >= d.candidates && d.candidates >= d.matched &&
    d.captured >= d.fragments && d.fragments >= d.matched && d.fragments >= d.groups &&
    d.inputBytes >= d.fragments && d.changed === (rust ? d.matched : 0) &&
    (d.changed ? d.outputBytes > d.inputBytes : d.outputBytes === d.inputBytes));
  if (rust) {
    check(row.worker === d.sha256 && row.assembly === 'inline' && c &&
      Object.keys(c).length === sizes.length+3 && sizes.every(k => c[k] === d[k]));
    checkCompiler({version:c.compilerVersion,mask:c.codegenMask,layout:c.layout});
  } else check(row.worker == null && row.assembly == null && c == null);
  check(r && installed.every(k => count(r[k])) && count(r.codeBytes) && count(r.bytes) &&
    r.total === r.compiled+r.refused+r.deferred && r.compiled === r.modules &&
    r.modules === d.groups && r.modules > 0 && r.modules === row.report.regions?.modules &&
    r.declined === 0 && r.invalid === 0 && r.stale === 0 && r.entries >= d.fragments &&
    r.codeBytes >= d.outputBytes && r.bytes > r.codeBytes);
  return abi;
}

// The caller also verifies the ABBA order, manifests, CPU normalization,
// restored state, browser, timing windows and calibration.
export function directPair(rows) {
  const [a,b,c,d] = rows;
  try {
    const abi = directAbi(a.direct);
    for (const row of rows) {
      check(receipt(row) === abi);
      check(row.direct.ownerDigest && row.direct.ownerDigest === a.direct.ownerDigest &&
        !row.direct.mark && !row.report.probe &&
        row.probes == null && row.inputProbe == null && row.listenerActive === true &&
        row.direct.sha256 === a.direct.sha256 && inputs.every(k => row.direct[k] === a.direct[k]) &&
        installed.every(k => row.regions[k] === a.regions[k]) &&
        row.regions.bytes-row.regions.codeBytes === a.regions.bytes-a.regions.codeBytes);
      guestWindow(row,a.coverage?.loadedTicks);
    }
    // This prepend keeps the complete original body and its imports.
    // The queued module also pays for any new helpers and metadata.
    const codeGrowth = b.regions.codeBytes-a.regions.codeBytes;
    const fragmentGrowth = b.direct.outputBytes-b.direct.inputBytes;
    check(a.regions.codeBytes === d.regions.codeBytes && b.regions.codeBytes === c.regions.codeBytes &&
      b.direct.outputBytes === c.direct.outputBytes && codeGrowth >= fragmentGrowth);
    return {abi,...Object.fromEntries(inputs.map(k => [k,b.direct[k]])),changed:b.direct.changed,
      fragmentGrowth,codeGrowth};
  } catch {
    return null;
  }
}

export function directTable(runs) {
  const [abi,...rest] = runs.map(({row}) => receipt(row));
  check(abi && rest.every(other => other === abi));
  const lines = ['Direct Rust '+directLabel(abi)+' experiment. The baseline checks the same owner without replacing it.',
    table(['Run','Captured','Packets','Candidates','Groups','Fragments','Matched','Changed','Input B','Output B'],
      runs.map(({row:{position,direct:d}}) => [position,d.captured,d.packets,d.candidates,d.groups,
        d.fragments,d.matched,d.changed,d.inputBytes,d.outputBytes].map(n)))];
  const marked = runs.filter(({row:r}) => r.direct.mark);
  const markers = directMarkers(abi);
  const save = abi === 'register_save_v1';
  const labels = save ? ['Register save','Fallback'] : ['Fast','Slow','Original','Interpreter'];
  if (marked.length) lines.push(
    table(['Run',...labels,...labels.map(label => label+'/s')],
      marked.map(({row:r,guest}) => [n(r.position),...markers.map(k => n(r.direct[k])),
        ...markers.map(k => number(r.direct[k]/guest,2))])),
    'Marked smoke only. Rates use guest seconds after restore.',
    save ? 'Register save and fallback count entries after the guard decision.' :
      'Fast and slow count completions. Original and interpreter count entries, including later halts.',
    'Counter reads bracket the gameplay window. Rates are approximate. Marked timings are excluded.');
  return lines;
}
