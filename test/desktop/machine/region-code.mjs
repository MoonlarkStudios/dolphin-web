// SPDX-License-Identifier: GPL-2.0-or-later
// Compile a retained body without executing it. Only the private output
// directory receives the allocated instruction listing and its identity.
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {machineChrome} from '../../rust-regions/machine-chrome.mjs';
import {instructionCounts} from '../../rust-regions/machine-instructions.mjs';
import {load, paired, readSelection} from './compare.mjs';
import {exactRegions} from './exact-regions.mjs';
import {recoverBlocks} from './multi-entry.mjs';
import {nativeCost, orderedMatch} from './weights.mjs';

function difference(browser, native) {
  if (!Number.isFinite(browser) || browser < 0 || !Number.isFinite(native) || native <= 0)
    throw Error('Invalid region CPU estimates');
  return {browser, native, difference:browser - native};
}

// A replacement can have a different CPU rank or Wasm length. Verify the
// source against the caller's original ordered matches before compiling it.
export function regionCosts(pair, row, matches) {
  const {body} = row;
  const parts = recoverBlocks(body);
  const joined = matches.length === 1;
  if (!parts || (!joined && matches.length !== parts.blocks.length) ||
      !Number.isSafeInteger(pair.native.ticks) || pair.native.ticks <= 0 ||
      !(pair.total > 0) || row.browser > pair.total + 0.001)
    throw Error('Invalid region comparison');
  let at = 0, samples = 0;
  for (const [i, block] of matches.entries()) {
    const entry = body.entries[i];
    const ops = joined ? body.ops : body.ops.slice(at, at + parts.blocks[i].length);
    const hits = block.near.samples + block.far.samples;
    samples += hits;
    if (!Number.isSafeInteger(hits) || hits <= 0 || samples > pair.native.ticks ||
        !orderedMatch({entry, entries:[entry], ops}, block))
      throw Error('Different region instructions');
    at += ops.length;
  }
  // The thread clock includes unmatched native samples and timer overruns.
  // The selected comparison only includes the exact sampled JIT64 blocks.
  return {kind:joined ? 'joined' : 'separate', estimatedThreadShare:row.browser / pair.total,
    cpuMsPerGuestSecond:{
      selected:difference(row.browser, nativeCost(matches, pair.perTick)),
      total:difference(pair.total, pair.native.ticks * pair.perTick)
    }};
}

export async function replayRegion(pair, row, matches, out, noInline = false) {
  const {body, rank} = row;
  if (typeof body.digest !== 'string' || !/^[0-9a-f]{64}$/.test(body.digest) ||
      typeof noInline !== 'boolean')
    throw Error('Expected a retained region body');
  const costs = regionCosts(pair, row, matches);
  await machineChrome(join(pair.folder, body.digest + '.wasm'), body.index, out, {noInline});
  const {evidence, text} = readSelection(pair, body, out);
  if (evidence.noInline !== noInline) throw Error('Different region inlining mode');

  // One validated Chrome sequence even if several native blocks matched.
  // Each numbered gap in the sequence precedes one allocated instruction.
  const listings = matches.map(b => instructionCounts(b.near.bytes, text));
  const chrome = {...listings[0].chrome, instructions:text.match(/^[ \t]*\d+: gap /gm).length};
  const nativeBlocks = listings.map(({native}, i) => ({
    ...native, ops:matches[i].ops.length, farBytes:matches[i].far.bytes.length / 2
  }));
  const native = Object.fromEntries(Object.keys(nativeBlocks[0]).map(key =>
    [key, nativeBlocks.reduce((sum, block) => sum + block[key], 0)]));
  return {scene:pair.scene, rank, noInline, entries:body.entries.length, ops:body.ops.length,
    wasmBytes:body.wasmBytes, optimizedBytes:evidence.instructionBytes, codeBytes:evidence.codeBytes,
    chrome, native, nativeBlocks, ...costs};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [native, browser, counters, scene, index, out, option] = process.argv.slice(2);
  if (!out || !/^[A-E]$/.test(scene) || !/^[1-9]\d*$/.test(index) ||
      !Number.isSafeInteger(Number(index)) || (option !== undefined && option !== '--no-inline') ||
      process.argv.length > 9)
    throw Error('Expected NATIVE_DIR BROWSER_DIR COUNTER_DIR SCENE RANK NEW_OUT [--no-inline]');
  try {
    const pair = paired(native, browser, scene);
    const probe = load(counters, 'multi', scene);
    const record = exactRegions(pair, probe).find(r => r.exclusive && r.row.rank === Number(index));
    if (!record) throw Error('No exclusive match');
    const result = await replayRegion(pair, record.row, record.matches, out, option === '--no-inline');
    console.log(JSON.stringify(result));
  } catch {
    // Filesystem and compiler errors can carry private paths or names.
    throw Error('Region replay failed. Check the exclusive rank, retained inputs and fresh output directory.');
  }
}
