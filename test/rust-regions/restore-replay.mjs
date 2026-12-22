// SPDX-License-Identifier: GPL-2.0-or-later
// Private offline check of a complete captured group. Never run guest
// instructions here. Emit only sizes and counts.
import {isDeepStrictEqual as same} from 'node:util';
import {instrumentSites} from '../gpr-traffic/emit.js';
import {readWords} from './direct-oracle.mjs';
import {registerRestoreCompiler} from './register-restore.js';
import {rebuildGroup,retainedGroup} from './retained-group.mjs';

const check = (ok,where) => { if (!ok) throw Error('Restore replay failed at '+where); };

export async function replayRestore(args,context,worker) {
  const {core,identity,regionHash} = context;
  const retained = retainedGroup(args);
  const bind = registerRestoreCompiler(worker,{identity,regionHash,
    readWords:(pc,count) => readWords(core,pc,count)});
  const drafts = [];
  const group = await rebuildGroup(retained,context,(job,owner,words) => {
    drafts.push(bind(job,words));
  });
  const {claims,lowered,assembleBytes,matched,gaps,entries} = group;
  const trials = [];
  let previous;
  for (const owners of [claims,lowered]) {
    const results = drafts.map((compile,i) => compile?.(claims[i],owners[i]));
    check(results.filter(Boolean).length === 1,'unique edit');
    const index = results.findIndex(Boolean);
    const result = results[index];
    const {fragment,prefix,receipt,hot,fallback} = result;
    const body = retained.selection.group[index];
    const expected = [];
    let cursor = 0;
    for (const [i,length] of body.lengths.entries()) {
      expected.push(body.entries[i],length,...body.ops.slice(cursor,cursor+length).map(op => op[1]));
      cursor += length;
    }
    check(body.entries.length === 11 && body.lengths.includes(22) && body.ops.length === 81 &&
      cursor === body.ops.length && same(receipt,Uint32Array.from(expected)),'source order');
    check(!previous || (previous.index === index && same(previous.prefix,prefix)),'batch agreement');
    previous = {index,prefix};
    const candidate = owners.slice();
    candidate[index] = fragment;
    const before = assembleBytes(owners).length, after = assembleBytes(candidate).length;
    candidate[index] = instrumentSites({...fragment,
      sites:[{offset:hot,address:0x10000000},{offset:fallback,address:0x10000008}]});
    const marked = assembleBytes(candidate).length;
    check(marked > after && after > before,'growth');
    trials.push({before,after,marked,added:fragment.code.length-owners[index].code.length});
  }
  return {matched,gaps,entries,owners:claims.length,trials};
}
