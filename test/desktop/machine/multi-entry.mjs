// SPDX-License-Identifier: GPL-2.0-or-later
// Static screen on unmodified, sampled browser controls. Every weight is
// exclusive leaf CPU for the whole owning function, including its shell.
import {pathToFileURL} from 'node:url';
import {checkCompiler} from '../../rust-regions/gameplay.mjs';
import {load} from './compare.mjs';
import {browserWeights, multiEntryMemory} from './weights.mjs';

const u32 = n => Number.isInteger(n) && n >= 0 && n <= 0xffffffff;
const aligned = n => u32(n) && n % 4 === 0;
const primary = w => w >>> 26;
const paired = w => [56,57,60,61].includes(primary(w));
const scalar = w => primary(w) >= 48 && primary(w) <= 55;

function branch(w) {
  const op = primary(w);
  return op === 16 || op === 18 || (op === 19 && [16,528].includes(w >>> 1 & 1023));
}

// This pinned BuildFragmentBlock disables branch following. The default
// PPCAnalyzer has no instruction reordering options. ANA1 preserves all
// occurrences in discovery order, even when two blocks share a suffix.
// A break from +4 must start a block, so its unique entry fixes the ordinal.
// Within a contiguous run, each intervening entry has exactly one position.
// Prefix cuts need no invented branch, resume address or successor.
export function recoverBlocks({entry, entries, ops}) {
  if (!Array.isArray(entries) || entries.length < 2 || entries.length > 64 ||
      entries[0] !== entry || !entries.every(aligned) || new Set(entries).size !== entries.length ||
      !Array.isArray(ops) || ops.length < entries.length || ops.length > entries.length * 264)
    return null;
  const source = new Map();
  for (const op of ops) {
    if (!Array.isArray(op) || op.length !== 2 || !aligned(op[0]) || !u32(op[1])) return null;
    const [pc, word] = op;
    if (pc < entry || (source.has(pc) && source.get(pc) !== word)) return null;
    source.set(pc, word);
  }
  const blocks = [];
  for (let start = 0; start < ops.length;) {
    if (ops[start][0] !== entries[blocks.length]) return null;
    let end = start + 1;
    while (end < ops.length && ops[end][0] === ops[end-1][0] + 4) ++end;
    const limit = end === ops.length ? entries.length : entries.indexOf(ops[end][0]);
    if (limit <= blocks.length) return null;
    while (blocks.length < limit) {
      const next = blocks.length + 1;
      const stop = next === limit ? end : start + (entries[next] - ops[start][0]) / 4;
      if (stop <= start || (next < limit && stop >= end) || stop - start > 264) return null;
      const words = ops.slice(start, stop).map(([,w]) => w);
      if (words.some((w, i) => i + 1 < words.length && branch(w))) return null;
      blocks.push(words);
      start = stop;
    }
  }
  return {blocks, overlap:source.size < ops.length};
}

// Consecutive lwz/stw through an unchanged nonzero base. A destination
// overwriting the base ends the run, including that load in neither run.
function sameBase(words) {
  let base = 0, run = 0;
  for (const w of words) {
    const ra = w >>> 16 & 31;
    const load = primary(w) === 32 && (w >>> 21 & 31) !== ra;
    if (!ra || (!load && primary(w) !== 36)) {
      run = 0;
      continue;
    }
    run = ra === base ? run + 1 : 1;
    base = ra;
    if (run >= 4) return true;
  }
  return false;
}

// Structural screens can overlap. All conditions must hold within one
// block. The four-access threshold deliberately excludes short prologues.
export const screens = {
  words: b => b.filter(w => [32,36].includes(primary(w))).length >= 4,
  sameBaseWords: sameBase,
  scalarSingle: b => b.filter(w => [48,52].includes(primary(w))).length >= 4 &&
    b.some(w => primary(w) === 59),
  pairedSingle: b => b.filter(w => [56,60].includes(primary(w)) && !(w & 0xf000)).length >= 4 &&
    b.some(w => primary(w) === 4 && [12,13,14,15,25,29].includes(w >>> 1 & 31))
};

export function multiEntryScreen(bodies, totalMs) {
  if (!Number.isFinite(totalMs) || totalMs <= 0) throw Error('Invalid thread CPU');
  const bin = () => ({owners:0, percent:0});
  const all = bin(), rejected = bin(), overlap = bin();
  const exclusive = {paired:bin(), scalar:bin(), integer:bin()};
  const families = Object.fromEntries(Object.keys(screens).map(k => [k, bin()]));
  for (const body of bodies) {
    if (!multiEntryMemory(body)) continue;
    function add(group) {
      ++group.owners;
      group.percent += 100 * body.ms / totalMs;
    }
    add(all);
    const result = recoverBlocks(body);
    if (!result) {
      add(rejected);
      continue;
    }
    const {blocks} = result;
    if (result.overlap) add(overlap);
    add(blocks.some(b => b.some(paired)) ? exclusive.paired :
      blocks.some(b => b.some(scalar)) ? exclusive.scalar : exclusive.integer);
    for (const [name, matches] of Object.entries(screens))
      if (blocks.some(matches)) add(families[name]);
  }
  return {all, rejected, overlap, exclusive, families};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [dir, scene] = process.argv.slice(2);
  if (!dir || process.argv.length > 4 || (scene !== undefined && !/^[A-E]$/.test(scene)))
    throw Error('Expected BROWSER_DIR [SCENE]');
  let identity;
  const results = [];
  for (const key of scene ?? 'DABEC') {
    try {
      const {row, profile, guest} = load(dir, 'browser', key);
      checkCompiler(row.result.preparation.prepared.regionCompiler);
      browserWeights(profile, guest.thread);
      const current = JSON.stringify([row.build, row.result.browser, row.cpus, row.siblings]);
      identity ??= current;
      if (identity !== current) throw Error('Mixed browser controls');
      results.push({scene:key, ...multiEntryScreen(profile.bodies, guest.thread.all.cpuMs)});
    } catch {
      throw Error('Invalid or missing browser control for scene ' + key);
    }
  }
  for (const result of results) console.log(JSON.stringify(result));
}
