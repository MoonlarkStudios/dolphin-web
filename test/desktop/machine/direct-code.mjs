// SPDX-License-Identifier: GPL-2.0-or-later
// Compare one exact paired function from two independent CPU profiles.
// Preserve full modules locally. Print ranks and aggregate costs only.
import {mkdirSync, readFileSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {isDeepStrictEqual} from 'node:util';
import {compareGuest} from '../../guest.mjs';
import {check} from '../../rust-regions/gameplay.mjs';
import {machineChrome} from '../../rust-regions/machine-chrome.mjs';
import {chromeCounts} from '../../rust-regions/machine-instructions.mjs';
import {inspect, paired, readSelection} from './compare.mjs';
import {verifyBrowserBuild} from './record.mjs';
import {pairedKernel} from './weights.mjs';

function selected(pair, direct) {
  const rows = pair.rows.filter(r => r.exact.length === 1 && pairedKernel(r.body.ops));
  if (rows.length !== 1 || !rows[0].body.digest || rows[0].body.direct !== (direct ? true : undefined))
    throw Error('Expected one retained paired function with an exact native match');
  return rows[0];
}

export function matchDirect(control, candidate) {
  const before = control.source, after = candidate.source;
  const a = before.result.preparation.prepared, b = after.result.preparation.prepared;
  compareGuest(before.result.guest, after.result.guest);
  if (control.scene !== candidate.scene || before.inputs !== after.inputs ||
      control.browser !== candidate.browser || before.cpus !== after.cpus ||
      control.builds[0] !== candidate.builds[0] || !/^[0-9a-f]{64}$/.test(a.planDigest) ||
      ['planDigest','entries','total','compiled','modules','deferred'].some(k => a[k] !== b[k]) ||
      !(a.codeBytes < b.codeBytes) || b.rust.large !== 1)
    throw Error('Mismatched direct profile settings');
  const original = selected(control, false), changed = selected(candidate, true);
  const {body} = original;
  const size = after.host === 'split' ? changed.body.privateBytes : changed.body.wasmBytes;
  if (body.name !== changed.body.name || !(size > body.wasmBytes) ||
      body.ops.some(([pc, word], i) => changed.body.ops[i][0] !== pc || changed.body.ops[i][1] !== word))
    throw Error('Different paired functions');
  return [original, changed];
}

// The browser receipt includes the edits before relocation. Allocation
// addresses can change across launches, so compare the normalized digest,
// ownership, original inventory and installed size in both timing orders.
export function matchTiming(sample, timed, direct) {
  compareGuest(sample.guest, timed.guest);
  const a = sample.preparation.prepared, b = timed.preparation.prepared;
  const fields = ['regionCompiler', 'planDigest', 'codeBytes', 'entries', 'modules', 'total',
    'compiled', 'deferred', 'rust'];
  if (direct) fields.push('blockInputs');
  if (sample.browser !== timed.browser || (direct && !a.rust?.digest) ||
      fields.some(key => !isDeepStrictEqual(a[key], b[key])))
    throw Error('Machine and timing plans differ');
}

export function checkTiming(pair, folder, direct) {
  verifyBrowserBuild(pair.source);
  for (const pass of [1, 2]) {
    const file = [pair.scene, direct ? 'rust' : 'cpp', pass].join('-') + '.json';
    const row = JSON.parse(readFileSync(join(folder, file)));
    matchTiming(pair.source.result, row.result, direct);
  }
}

async function replay(pair, row, out, noInline) {
  const {body, rank, browser} = row;
  const path = join(pair.folder, body.digest + '.wasm');
  await machineChrome(path, body.index, out, {noInline});
  const listing = await inspect(pair, rank, out);
  if (listing.noInline !== noInline) throw Error('Different inlining setting');
  const result = {estimatedBodyMsPerGuestSecond:browser, estimatedThreadShare:browser / pair.total,
    ...listing};
  if (pair.source.host === 'split') {
    // The private function has no CPU sample under the public name.
    // Compile it independently and report static counts only.
    const target = {digest:body.digest, index:body.privateIndex,
      name:'paired_cold_' + body.privateOwner, wasmBytes:body.privateBytes};
    const fallback = join(out, 'private');
    await machineChrome(path, target.index, fallback, {noInline});
    const {evidence, text} = readSelection(pair, target, fallback);
    if (evidence.noInline !== noInline) throw Error('Different private inlining setting');
    result.private = {wasmBytes:target.wasmBytes, optimizedBytes:evidence.instructionBytes,
      chrome:chromeCounts(text)};
  }
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [native, browser, direct, timing, scene, out, option] = process.argv.slice(2);
  if (!out || (option !== undefined && option !== '--no-inline') || process.argv.length > 9)
    throw Error('Expected NATIVE_DIR BROWSER_DIR DIRECT_DIR TIMING_DIR SCENE OUT [--no-inline]');
  const [trial] = check(timing);
  const a = paired(native, browser, scene);
  const b = paired(native, direct, scene, trial.hits.pass === 'pairedSplit' ? 'split' : 'direct');
  const [original, changed] = matchDirect(a, b);
  checkTiming(a, timing, false);
  checkTiming(b, timing, true);
  mkdirSync(out, {mode:0o700});
  const noInline = option === '--no-inline';
  console.log(JSON.stringify({original:await replay(a, original, join(out, 'original'), noInline),
    changed:await replay(b, changed, join(out, 'changed'), noInline)}));
}
