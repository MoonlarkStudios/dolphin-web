// SPDX-License-Identifier: GPL-2.0-or-later
// Match counter outcomes to independent CPU samples. Counts have a wider
// window and must never be used to apportion sampled milliseconds.
import {pathToFileURL} from 'node:url';
import {guardCompiler} from '../../../compiler/tests/paired-guard.mjs';
import {compareGuest} from '../../guest.mjs';
import {checkCompiler} from '../../rust-regions/gameplay.mjs';
import {load, paired} from './compare.mjs';
import {pairedKernel} from './weights.mjs';

const count = n => Number.isSafeInteger(n) && n >= 0;
const empty = () => ({sites:0, passed:0, failed:0});

export function outcomes(rows, profile, visits, compile, total) {
  const all = empty(), unmatched = empty(), selected = [];
  const percent = {onlyPass:0, onlyFail:0, mixed:0, idle:0};
  const seen = new Set();
  const sampled = new Map(rows.map(r => [r.body.name, r]));
  if (profile.version !== 1 || !Array.isArray(profile.bodies) || !profile.bodies.length ||
      profile.bodies.length > 4096 || !count(visits) || !visits ||
      !Number.isFinite(total) || total <= 0) throw Error('Invalid paired profile');
  for (const {name, words, passed, failed} of profile.bodies) {
    if (!/^r[0-9a-f]{8}_f[0-9a-f]{8}$/.test(name) || seen.has(name) ||
        !count(passed) || !count(failed) || !compile(words)) throw Error('Invalid paired evidence');
    seen.add(name);
    const match = sampled.get(name);
    const buckets = [all];
    if (match) {
      const {body, rank} = match;
      if (!body.ops || body.entries.length !== 1 || body.ops.length !== words.length ||
          body.ops.some(([pc, w], i) => pc !== body.entry + 4*i || w !== words[i]))
        throw Error('Paired source mismatch');
      const category = passed ? (failed ? 'mixed' : 'onlyPass') : failed ? 'onlyFail' : 'idle';
      percent[category] += 100 * match.browser / total;
      if (pairedKernel(body.ops)) selected.push({rank, passed, failed});
    } else buckets.push(unmatched);
    for (const bucket of buckets) {
      ++bucket.sites;
      bucket.passed += passed;
      bucket.failed += failed;
    }
  }
  if (all.passed + all.failed !== visits) throw Error('Unaccounted paired visits');
  const missing = rows.filter(({body}) => !seen.has(body.name) && body.entries.length === 1 &&
    body.ops?.every(([pc], i) => pc === body.entry + 4*i) && compile(body.ops.map(([,w]) => w)));
  return {all, unmatched, missing:missing.length, percent, selected};
}

function check(pair, probe, compile) {
  const {source, rows, scene} = pair;
  const {row, guest, profile} = probe;
  const a = source.result.preparation.prepared, b = row.result.preparation.prepared;
  compareGuest(source.result.guest, guest);
  checkCompiler(b.regionCompiler);
  if (source.inputs !== row.inputs || source.cpus !== row.cpus || source.result.browser !== row.result.browser ||
      JSON.stringify(source.siblings) !== JSON.stringify(row.siblings) || !/^[0-9a-f]{64}$/.test(a.planDigest) ||
      ['planDigest','entries','total','compiled','modules','deferred'].some(k => a[k] !== b[k]) ||
      !(a.codeBytes < b.codeBytes) || b.rust.pass !== 'paired' || b.rust.bodies !== profile.bodies.length)
    throw Error('Different paired plan or replay');
  return {scene, ...outcomes(rows, profile, row.result.rustHits, compile, pair.total)};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [native, browser, probes, scene] = process.argv.slice(2);
  if (!probes || scene !== undefined && !/^[A-E]$/.test(scene))
    throw Error('Expected NATIVE_DIR BROWSER_DIR COUNTER_DIR [SCENE]');
  const compile = guardCompiler();
  let identity;
  for (const name of scene ?? 'DABEC') {
    const pair = paired(native, browser, name);
    const probe = load(probes, 'paired', name);
    const current = JSON.stringify([...pair.builds, pair.browser, probe.row.build, probe.row.cpus]);
    identity ??= current;
    if (identity !== current) throw Error('Different paired builds or CPU sets');
    console.log(JSON.stringify(check(pair, probe, compile)));
  }
}
