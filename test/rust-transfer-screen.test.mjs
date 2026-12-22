// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {rankTransfers} from './desktop/machine/transfer-screen.mjs';

function owner(name, ms, words, hits) {
  const entry = 0x80007000;
  const ops = words.map((w,i) => [entry + 4*i,w]);
  const entries = ops.map(([pc]) => pc);
  const body = {name, entry, entries, ops, ms};
  const sites = {counts:{inner:1}, blocks:words.map(() => ({}))};
  return {row:{body,sites,entries:1024},hits};
}

function rank(...items) {
  const counters = new Map(), ranks = new Map();
  for (const [i,{row:{body},hits}] of items.entries()) {
    ranks.set(body.name,i+1);
    if (hits) counters.set(body.name,{hits});
  }
  return rankTransfers(items.map(v => v.row),counters,ranks,100);
}

test('repeated starts and repeated sites never multiply a whole-owner CPU weight', () => {
  const first = owner('a',7,[0x4e800421,0x4e800020,0x4e800421],[12,4,3]);
  const second = owner('b',8,[0x4e800421,0x4e800020],[1,0]);
  second.row.entries--;
  const {groups:g} = rank(first,second);
  assert.equal(g.ctrCall.owners,2);
  assert.equal(g.ctrCall.sites,3);
  assert.equal(g.ctrCall.starts,16);
  assert.equal(g.ctrCall.percent,15);
  assert.equal(g.ctrCall.large.owners,1);
  assert.equal(g.ctrCall.single.owners,1);
  assert.equal(g.ctrCall.alsoStartedContinuation.owners,1);
  assert.equal(g.linkReturn.owners,1);
  assert.deepEqual(g.ctrCall.top.map(t => t.rank),[2,1]);
});

test('classify unconditional transfers separately and exclude unmarked and inactive sites', () => {
  const {covered,marked,groups:g} = rank(
    owner('a',5,[0x4e800420,0x48000005,0x4e800020],[2,3,0]),
    owner('b',11,[0x4e800421,0x4e800020]),
    owner('c',4,[0x4d820020,0x4e800421],[4,0]));
  assert.equal(covered.owners,3);
  assert.equal(marked.owners,2);
  assert.equal(g.ctrCall.owners,0);
  assert.equal(g.ctrJump.owners,1);
  assert.equal(g.directCall.owners,1);
  assert.equal(g.directCall.alsoStartedContinuation.owners,0);
  assert.equal(g.linkReturn.owners,0);
});

test('reject duplicate owners, impossible time and inconsistent site counts', () => {
  const a = owner('a',5,[0x4e800420,0x4e800020],[4,1]);
  assert.throws(() => rank(a,a));
  assert.throws(() => rank(owner('b',101,[0x4e800421,0x4e800020])));
  a.row.sites.blocks.pop();
  assert.throws(() => rank(a));
});

test('direct call routes require agreement between the final branch, public entries and Wasm', () => {
  const a = owner('a',3,[0x48000009,0x48000013,0x4bfffff9,0x48000005,0x48000009],[7,8,9,2,31]);
  const {body,sites} = a.row;
  a.row.contains = pc => pc === body.entry || pc === body.entry + 8;
  const local = {guestCall:1,localCall:true}, stub = {guestCall:1,exitCall:true};
  sites.blocks = [local,stub,local,{...stub,guestCall:2},local];
  const {groups:g} = rank(a);
  assert.equal(g.localCall.sites,2);
  assert.equal(g.localCall.starts,16);
  assert.equal(g.exitCall.sites,1);
  assert.equal(g.exitCall.starts,8);
  assert.equal(g.otherCall.sites,2);
  assert.equal(g.otherCall.starts,33);
  assert.equal(g.directCall.starts,57);
  assert.equal(g.directCall.owners,1);
  assert.equal(g.localCall.percent,3);
});
