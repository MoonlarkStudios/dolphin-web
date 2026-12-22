// SPDX-License-Identifier: GPL-2.0-or-later
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {carryBins, carryCounters, carrySite, carrySnapshot} from './rust-regions/carry-sites.js';
import {checkCensus} from './rust-regions/census.js';
import {trials} from './rust-regions/gameplay.mjs';
import {rustRoutes} from './rust-regions/routes.mjs';

const empty = () => Object.fromEntries(carryCounters.map(key => [key, 0]));
const edge = (tier, stores, loads) => 65 + (tier * 33 + stores) * 33 + loads;

test('register histogram counts taken branches, register runs and weighted opportunities separately', () => {
  const counts = new BigUint64Array(carryBins);
  counts[0] = 6n;
  counts[2] = 9n;
  counts[32] = 2n;
  counts[33] = 7n;
  counts[64] = 1n;
  counts[edge(0, 0, 3)] = 10n;
  counts[edge(0, 1, 1)] = 1n;
  counts[edge(1, 3, 4)] = 3n;
  counts[edge(2, 0, 1)] = 2n;
  assert.deepEqual(carrySnapshot(counts), {activations:6, loads:82, stores:39,
    plainEdges:11, plainLoads:31, plainStores:1, helperEdges:3, helperLoads:12, helperStores:9,
    opaqueEdges:2, opaqueLoads:2, opaqueStores:0});
  counts[32] = 2n ** 48n;
  assert.throws(() => carrySnapshot(counts), /Unsafe/);
});

test('register branches require a valid source and a nonempty transfer', () => {
  const code = [0x20, 0, 0x0d, 0x0c];
  assert.equal(carrySite(code, 0, 32).name, 'loads');
  assert.equal(carrySite(code, 0, 33).name, 'stores');
  assert.equal(carrySite(code, 2, edge(0, 1, 1)).edge, true);
  assert.equal(carrySite(code, 3, edge(1, 32, 32)).edge, false);
  assert.throws(() => carrySite(code, 2, 1));
  assert.throws(() => carrySite(code, 0, edge(2, 0, 1)));
  for (const bin of [edge(0,0,0), edge(1,2,1), edge(2,1,2), carryBins, -1])
    assert.throws(() => carrySite(code, 2, bin));
  const counts = new BigUint64Array(carryBins);
  counts[edge(1,2,1)] = 1n;
  assert.throws(() => carrySnapshot(counts), /transfer/);
});

test('carry is diagnostic only and counts each static edge insertion once', () => {
  assert.deepEqual(trials('8-11', 'carry'), trials('8-11', 'census'));
  assert.throws(() => rustRoutes(new Map(), 'timing', 'carry'));
  const sites = {...empty(), activations:1, loads:2, stores:2, plainEdges:1, plainLoads:1, plainStores:1};
  const stats = {pass:'carry', mode:'hits', fragments:2, inspected:1, inputBytes:5000,
    inspectedBytes:4096, inserted:6, sites};
  const row = {preparation:{prepared:{rust:stats}}, rustHits:1, rustCensus:{...sites}};
  checkCensus(row, 'carry');
  for (const change of [{plainStores:2}, {plainLoads:33}, {plainEdges:2}, {opaqueLoads:1}, {stores:0}])
    assert.throws(() => checkCensus({...row, rustCensus:{...sites, ...change}}, 'carry'));
  for (const change of [{inspectedBytes:4095}, {inserted:8}, {sites:{...sites, plainLoads:0}}])
    assert.throws(() => checkCensus({...row, preparation:{prepared:{rust:{...stats, ...change}}}}, 'carry'));
});
