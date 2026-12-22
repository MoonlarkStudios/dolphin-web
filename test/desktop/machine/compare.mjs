// SPDX-License-Identifier: GPL-2.0-or-later
// All printed output uses within-scene ranks. Never log code, names or PCs.
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {compareGuest} from '../../guest.mjs';
import {checkCores} from '../matched-hosts.mjs';
import {checkCompiler} from '../../rust-regions/gameplay.mjs';
import {targetOf} from '../../rust-regions/machine-chrome.mjs';
import {validate} from './record.mjs';
import {parentMachines} from '../../rust-regions/routes.mjs';
import {browserWeights, nativeWeights, compareBodies, nativeCost, pairedKernel, pairedMemory,
  multiEntryMemory} from './weights.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const digest = s => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s);
const read = path => JSON.parse(readFileSync(path));

export function load(dir, host, scene) {
  const folder = join(dir, scene + '-' + host);
  const row = read(join(folder, 'replay.json'));
  const bytes = readFileSync(join(folder, 'code.json'));
  if (row.host !== host || row.scene !== scene || !digest(row.build) || !digest(row.inputs) ||
      row.code !== hash(bytes)) throw Error('Machine profile identity mismatch');
  checkCores(row.cpus, row.siblings);
  return {folder, row, guest:validate(row), profile:JSON.parse(bytes)};
}

export function checkModules({folder, row, profile}) {
  checkCompiler(row.result.preparation.prepared.regionCompiler);
  const seen = new Map();
  const owners = parentMachines.includes(row.host) ? profile.parentOwners : [];
  if (parentMachines.includes(row.host) && owners?.length !== 3) throw Error('Missing parent modules');
  for (const [i, body] of profile.bodies.concat(owners).entries()) {
    if (i >= 100 && i < profile.bodies.length && body.digest === undefined) continue;
    if (!digest(body.digest)) throw Error('Missing private Wasm module');
    if (!seen.has(body.digest)) {
      const bytes = readFileSync(join(folder, body.digest + '.wasm'));
      if (hash(bytes) !== body.digest) throw Error('Changed private Wasm module');
      seen.set(body.digest, bytes);
    }
    const t = targetOf(seen.get(body.digest), body.index);
    if (t.name !== body.name || t.bodyBytes !== body.wasmBytes)
      throw Error('Profile does not identify the assembled function');
    if (['split','bridge','words','material','live','reuse','parentLive'].includes(row.host) && body.direct) {
      const cold = targetOf(seen.get(body.digest), body.privateIndex);
      if (cold.name !== 'paired_cold_' + body.privateOwner || cold.bodyBytes !== body.privateBytes ||
          cold.index <= t.index)
        throw Error('Private function identity mismatch');
    }
  }
}

export function paired(nativeDir, browserDir, scene, host = 'browser') {
  if (!/^[A-E]$/.test(scene) || !['browser', 'direct', 'split', 'words', 'bridge', 'merged', 'joint', 'material', 'live', 'reuse', ...parentMachines].includes(host))
    throw Error('Unknown machine pair');
  const n = load(nativeDir, 'native', scene);
  const b = load(browserDir, host, scene);
  if (n.row.inputs !== b.row.inputs || n.row.cpus !== b.row.cpus ||
      JSON.stringify(n.row.siblings) !== JSON.stringify(b.row.siblings))
    throw Error('Unmatched diagnostic settings');
  compareGuest(n.guest, b.guest);
  const native = nativeWeights(n.profile, n.guest.cpuMs);
  browserWeights(b.profile, b.guest.thread);
  checkModules(b);
  const perTick = n.guest.cpuMs / native.ticks / n.guest.guestSeconds;
  const rows = compareBodies(b.profile.bodies, n.profile.blocks, b.guest.guestSeconds, perTick);
  const total = b.guest.thread.all.cpuMs / b.guest.guestSeconds;
  const browser = b.row.result.browser;
  return {scene, browser, rows, total, native, perTick, folder:b.folder, source:b.row,
    builds:[n.row.build, b.row.build], samples:b.guest.thread.all.cpuProfile.samples};
}

// Sum only disjoint browser function weights. Union touching native
// blocks before counting samples even if several guest ranges overlap.
export function summarize({scene, rows, total, native, perTick, samples}) {
  function cohort(matches) {
    const subset = rows.filter(matches);
    const blocks = new Set();
    let browser = 0;
    for (const r of subset) {
      browser += r.browser;
      for (const block of r.touching) blocks.add(block);
    }
    return {bodies:subset.length, browser, percent:100*browser/total,
      overlappingNative:nativeCost(blocks, perTick)};
  }
  function describe(r) {
    return {rank:r.rank, words:r.body.ops.length, entries:r.body.entries.length,
      browser:r.browser, percent:100*r.browser/total, overlappingNative:r.overlap,
      exactNative:nativeCost(r.exact, perTick), overlapBlocks:r.touching.size,
      exactBlocks:r.exact.length, difference:r.difference};
  }
  return {scene, native, samples, total, sampled:cohort(() => true), verified:cohort(r => r.body.ops),
    overlapping:cohort(r => r.touching.size), ordered:cohort(r => r.exact.length === 1),
    multiEntryMemory:cohort(r => multiEntryMemory(r.body)),
    pairedMemory:cohort(r => pairedMemory(r.body.ops)),
    kernel:rows.filter(r => pairedKernel(r.body.ops)).map(describe),
    candidates:rows.filter(r => r.exact.length === 1 && r.difference > 0)
      .sort((a,b) => b.difference - a.difference).slice(0,5).map(describe)};
}

export function readSelection(pair, body, out) {
  const evidence = read(join(out, 'evidence.json'));
  if (evidence.moduleSha256 !== body.digest || evidence.name !== body.name || evidence.index !== body.index ||
      evidence.bodyBytes !== body.wasmBytes || evidence.product !== 'Chrome/' + pair.browser ||
      evidence.compiler !== 'TurboFan' || evidence.stage !== 'after register allocation' ||
      typeof evidence.noInline !== 'boolean' || !Number.isSafeInteger(evidence.codeBytes) ||
      !Number.isSafeInteger(evidence.instructionBytes) || evidence.instructionBytes <= 0 ||
      evidence.instructionBytes > evidence.codeBytes)
    throw Error('Different compiler replay');
  const text = readFileSync(join(out, 'selection.txt'), 'utf8');
  if (hash(text) !== evidence.selectionSha256) throw Error('Changed instruction selection');
  return {evidence, text};
}

export async function inspect(pair, rank, out) {
  const r = pair.rows[rank-1];
  if (!r || !r.body.digest || r.exact.length !== 1)
    throw Error('Expected one native match for a retained browser body');
  const {body} = r;
  const {evidence, text} = readSelection(pair, body, out);
  const {instructionCounts} = await import('../../rust-regions/machine-instructions.mjs');
  const {near, far} = r.exact[0];
  return {scene:pair.scene, rank, noInline:evidence.noInline, ops:body.ops.length, wasmBytes:body.wasmBytes,
    optimizedBytes:evidence.instructionBytes, nativeFarBytes:far.bytes.length / 2,
    ...instructionCounts(near.bytes, text)};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [native, browser, scene, rank, out] = process.argv.slice(2);
  if (!native || !browser || Boolean(rank) !== Boolean(out) || (rank && !scene))
    throw Error('Expected NATIVE_DIR BROWSER_DIR [SCENE [RANK CHROME_DIR]]');
  let identity;
  for (const name of scene ? [scene] : 'DABEC') {
    const pair = paired(native, browser, name);
    const current = JSON.stringify([pair.builds, pair.browser]);
    identity ??= current;
    if (identity !== current) throw Error('Different builds across scenes');
    console.log(JSON.stringify(rank ? await inspect(pair, Number(rank), out) : summarize(pair)));
  }
}
