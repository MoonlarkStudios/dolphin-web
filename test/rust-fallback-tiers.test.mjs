// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import test from 'node:test';
import {moduleTotals, signatures, trace} from './desktop/machine/tiers/events.mjs';
import {chromiumOptions} from './desktop/machine/tiers/adapter.mjs';

function inputs() {
  const roster = [['r00000000_f00000000', 4, 22, 6, 11], ['r00000000_f00000004', 5, 80, null, null]];
  const names = new Map([[1, 'header'], [2, 'inner'], [3, 'exit'],
    [4, roster[0][0]], [5, roster[1][0]], [6, 'paired_cold_0']]);
  const bodies = new Map([6, 40, 90, 22, 80, 11].map((length,i) => [i+1,{code:{length}}]));
  return {roster, module:{names, imports:['chain'], bodies}};
}

function lines(id) {
  return [...inputs().module.bodies].map(([i,{code}]) =>
    '[pid=1][out] Compiled function ' + id + '#' + i + ' using Liftoff, took 1 μs and 12 bytes; bodysize ' +
      code.length + ' codesize 108');
}

function read(lines) {
  const {module, roster} = inputs();
  const log = trace(() => 123);
  for (const text of lines) log.line(text);
  return log.finish(signatures(roster, module, 0, 1));
}

test('match all headers and the complete public/private vector with unordered tiers', () => {
  const original = lines('0x10');
  const turbo = original[3].replace('Liftoff', 'TurboFan').replace('108','2380') + ' name r00000000_f00000000';
  const {events, proof} = read([turbo, ...original]);
  assert.equal(proof.matchingHeaders, 3);
  assert.deepEqual(events.get(4).TurboFan, {at:123, bytes:2380});
  assert.equal(events.get(4).Liftoff.bytes, 108);
  assert.deepEqual(moduleTotals(events,123),{functions:6,
    liftoff:{functions:6,codeBytes:648,beforeStartBytes:0},
    turboFan:{functions:1,codeBytes:2380,beforeStartBytes:0}});
  assert.equal(moduleTotals(events,124).turboFan.beforeStartBytes,2380);
  assert(!JSON.stringify(proof).includes('r00000000'));
  assert.equal(read([turbo.replace('f00000000','f00000004'), ...original]).events, null);
});

test('reject missing header, extras, repeated rows, header mismatch, incomplete or ambiguous target', () => {
  const original = lines('0x10');
  for (const bad of [original.slice(1), original.slice(0,-1), [...original,...lines('0x11')],
    [...original,original[0]], [...original,original[0].replace('#1','#7')],
    [original[0].replace('bodysize 6','bodysize 5'),...original.slice(1)]])
    assert.equal(read(bad).events, null);
  const {module, roster} = inputs();
  assert.throws(() => signatures([roster[0]], module, 0, 1));
  assert.throws(() => signatures([...roster, roster[1]], module, 0, 1));
  assert.throws(() => read(['[pid=1][err] unknown flag']));
});

test('check competing larger public body receipt even with a complete observed target', () => {
  const {module, roster} = inputs();
  roster.push(...[22, 80, 11, 90].map((n,i) => ['r00000040_f0000000' + i, 4+i, n, null, null]));
  const log = trace();
  for (const s of lines('0x10')) log.line(s);
  const {proof, events} = log.finish(signatures(roster, module, 0, 2));
  assert.equal(proof.alternatives, 1);
  assert.equal(events, null);
});

test('normal sandboxed configuration adds only compiler event reporting', () => {
  const opts = chromiumOptions();
  assert.equal(opts.chromiumSandbox, true);
  assert.deepEqual(opts.args.filter(s=>s.startsWith('--js-flags')), ['--js-flags=--trace-wasm-compilation-times']);
});
