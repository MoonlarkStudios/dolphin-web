// SPDX-License-Identifier: GPL-2.0-or-later
// Private input to the grouped call experiment. Never print the recipe.
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {transfer} from '../../rust-regions/expressions.js';
import {profilePlacement} from '../../rust-regions/placement-study.mjs';
import {pairedPath} from '../../rust-regions/routes.mjs';
import {checkCores} from '../matched-hosts.mjs';

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

// Match fragmentBinder's bounded, source-backed packet. Discovery order
// can include gaps and overlapping suffixes, with one end per shared PC.
function span({entries,lengths,ops}) {
  const start = entries[0];
  if (start < 0x80000000 || ops.length > 256) return null;
  const ends = new Map();
  let high = start;
  for (const [i,pc] of entries.entries()) {
    const end = pc+4*lengths[i];
    if (pc < start || end > start+1024 || end > 0x81800000) return null;
    for (let at = pc; at < end; at += 4) {
      if (ends.has(at) && ends.get(at) !== end) return null;
      ends.set(at,end);
    }
    high = Math.max(high,end);
  }
  return high;
}

function identify({entries,lengths,ops}) {
  return {entry:entries[0],entries:entries.slice(),lengths:lengths.slice(),digest:hash(ops)};
}

// Input is exclusively the private callback from localReturns. It has
// checked every instruction occurrence, relative target and LR, common
// ownership, matched return frequency in all three arms and local routing
// in the cumulative build. The dry run screens only the paired target.
export function selectPaired(rows,{scene,inputs,cpus,siblings},emit) {
  checkCores(cpus,siblings);
  if (!/^[A-E]$/.test(scene) || !/^[0-9a-f]{64}$/.test(inputs))
    throw Error('Invalid paired replay identity');
  const candidates = [];
  for (const {caller,target,site,args,sampled} of rows) {
    if (!sampled || !args || site.redispatched || target.entries.length !== 1) continue;
    const block = caller.entries.indexOf(site.pc);
    if (caller.lengths[block] !== 4 || caller.entries.indexOf(site.lr) <= block) continue;
    const at = caller.lengths.slice(0,block).reduce((a,b) => a+b,0);
    const setup = caller.ops.slice(at,at+3);
    if (setup.some(([,w]) => ![14,15].includes(w >>> 26)) ||
        (caller.ops[at+3][1] & 3) !== 1) continue; // relative bl
    const a = span(caller), b = span(target);
    if (!a || !b || (a > target.entries[0] && b > caller.entries[0])) continue;
    const words = Uint32Array.from(target.ops,([,word]) => word);
    if (emit(words,words.length,site.target))
      candidates.push({caller,target,site,block});
  }
  // Select one exact label, even if the same caller also reaches the
  // same target from another label. Never use CPU ranks as identities.
  candidates.sort((a,b) => b.site.invoked-a.site.invoked || a.site.pc-b.site.pc);
  if (!candidates.length) throw Error('Missing eligible paired call');
  const [{caller,target,block}] = candidates;
  const config = {scene,inputs,cpus,siblings:siblings.slice(),owners:[identify(caller),identify(target)],
    edges:[{caller:0,block,target:1}]};
  return {...config,recipe:hash(config)};
}

// Replay the complete audited study. The callback sees the very same
// validated owners used for the public summary, never a reopened capture.
export async function pairedSelection(studyDir,captureName,scene) {
  try {
    const module = new WebAssembly.Module(readFileSync(pairedPath));
    const emit = transfer(module,'guard','publish','paired_body_v1',2,() => true);
    let selection;
    await profilePlacement(studyDir,captureName,scene,undefined,'returns',(rows,identity) => {
      if (selection || identity.scene !== scene) throw Error('Inconsistent paired replay');
      selection = selectPaired(rows,identity,emit);
    });
    if (selection) return selection;
  } catch {
    // The underlying errors can include private input paths or guest data.
  }
  throw Error('Could not verify paired call selection');
}
