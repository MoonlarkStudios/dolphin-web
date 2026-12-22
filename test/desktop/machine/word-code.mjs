// SPDX-License-Identifier: GPL-2.0-or-later
// Inspect a direct replacement for the joined E path. Require independent
// evidence for both entries, the matching native block and the timed build.
import {mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {isDeepStrictEqual} from 'node:util';
import {compareGuest} from '../../guest.mjs';
import {check} from '../../rust-regions/gameplay.mjs';
import {load, paired} from './compare.mjs';
import {checkTiming} from './direct-code.mjs';
import {exactRegions} from './exact-regions.mjs';
import {replayRegion} from './region-code.mjs';

export function matchWordRegion(control, candidate, records) {
  const a = control.source, b = candidate.source;
  const before = a.result.preparation.prepared, after = b.result.preparation.prepared;
  compareGuest(a.result.guest, b.result.guest);
  if (a.host !== 'browser' || b.host !== 'words' || control.scene !== candidate.scene ||
      a.inputs !== b.inputs || a.cpus !== b.cpus || !isDeepStrictEqual(a.siblings, b.siblings) ||
      control.browser !== candidate.browser || control.builds[0] !== candidate.builds[0] ||
      ['planDigest','entries','total','compiled','modules','deferred'].some(k => before[k] !== after[k]) ||
      !(before.codeBytes < after.codeBytes) || after.rust?.changed !== 1)
    throw Error('Different word return profile settings');
  const rows = candidate.rows.filter(r => r.body.direct);
  if (rows.length !== 1) throw Error('Missing sampled word return function');
  const changed = rows[0], {body} = changed;
  const record = records.find(r => r.exclusive && r.kind === 'joined' && r.row.body.name === body.name);
  const original = record?.row.body;
  if (!original?.digest || !body.digest || original.direct || body.ops?.length !== 6 ||
      original.wasmBytes !== body.privateBytes || body.wasmBytes !== after.rust.publicBytes ||
      body.privateBytes !== after.rust.privateBytes || !isDeepStrictEqual(body.entries, original.entries) ||
      !isDeepStrictEqual(body.ops, original.ops)) throw Error('Different word return source');
  return {original:record.row, changed, matches:record.matches};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [native, profiles, counters, timing, out, option] = process.argv.slice(2);
  if (!out || (option !== undefined && option !== '--no-inline') || process.argv.length > 8)
    throw Error('Expected NATIVE_DIR PROFILES_DIR COUNTER_DIR TIMING_DIR NEW_OUT [--no-inline]');
  const trials = check(timing);
  if (trials.length !== 2 || trials[0].hits?.pass !== 'wordReturn') throw Error('Expected word return timing');
  const scene = trials[0].scene;
  const a = paired(native, profiles, scene);
  const b = paired(native, profiles, scene, 'words');
  const records = exactRegions(a, load(counters, 'multi', scene));
  const {original, changed, matches} = matchWordRegion(a, b, records);
  checkTiming(a, timing, false);
  checkTiming(b, timing, true);
  mkdirSync(out, {mode:0o700});
  const noInline = option === '--no-inline';
  const before = await replayRegion(a, original, matches, join(out, 'original'), noInline);
  const after = await replayRegion(b, changed, matches, join(out, 'changed'), noInline);
  console.log(JSON.stringify({before, after}));
}
